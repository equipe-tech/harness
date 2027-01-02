import { userInfo } from 'node:os'
import { join } from 'node:path'

import { accessTokenFile, serverStateFile } from '@harness/contracts/server-state'
import { workspaceEnvironment } from '@harness/contracts/workspace-environment'
import { localDatabase } from '@harness/server/local-connection'
import { ConfigProvider, Deferred, Effect, Fiber, FileSystem, Redacted, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

import { node } from '../../server/src/environment-node.fixture.ts'
import { pairSshWorkspace } from './ssh-pairing.ts'

const real = process.env.HARNESS_TEST_SSHD === '1'

export const sshNode = Effect.fnUntraced(function* (
  name: string,
  beforeReply?: Effect.Effect<void>,
) {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped({ directory: '/tmp', prefix: 'node-' })

  const socket = join(
    yield* fs.makeTempDirectoryScoped({ directory, prefix: 'node~' }),
    'server.sock',
  )

  const token = Redacted.make(crypto.randomUUID())

  const server = yield* node(
    name,
    crypto.getRandomValues(new Uint8Array(32)),
    { socket, token },
    beforeReply,
  )

  const credentials = join(directory, 'pairing')

  const provider = ConfigProvider.layer(
    ConfigProvider.fromEnvRecord({
      HARNESS_DATABASE: join(directory, 'threads.sqlite'),
    }),
  )

  const database = yield* localDatabase.pipe(Effect.provide(provider))

  const state = {
    socket,
    pid: process.pid,
    url: server.target.origin,
    environment: workspaceEnvironment(server.environmentId),
  }

  yield* fs.writeFileString(serverStateFile(database), JSON.stringify(state), { mode: 0o600 })

  yield* fs.writeFileString(accessTokenFile(database), Redacted.value(token), { mode: 0o600 })

  yield* pairSshWorkspace(credentials).pipe(Effect.provide(provider))

  return { server, credentials, socket, provider, database }
})

const makeKey = Effect.fnUntraced(function* (file: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

  const child = yield* spawner.spawn(
    ChildProcess.make('/usr/bin/ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', file]),
  )

  if ((yield* child.exitCode) !== 0) {
    return yield* Effect.die('Could not generate the disposable key')
  }
})

export const loopbackPort = () => {
  const probe = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data: () => undefined } })
  const { port } = probe

  probe.stop()

  return port
}

const startupFailures = [
  [/address already in use/iu, 'address already in use'],
  [/permission denied/iu, 'permission denied'],
  [/privilege separation/iu, 'privilege separation unavailable'],
  [/host key|hostkeys/iu, 'host key unavailable'],
  [/configuration option|bad configuration|badly formatted/iu, 'invalid configuration'],
] as const

const session = (directory: string, database: string | undefined) => {
  if (!database) {
    return ['MaxSessions 0']
  }

  const entry = join(import.meta.dir, 'node-info.fixture.ts')

  return [
    'MaxSessions 1',
    'PermitUserRC no',
    'PermitTTY no',
    `SetEnv HOME=${directory} ZDOTDIR=${directory} HARNESS_DATABASE=${database}`,
    `ForceCommand ${Bun.$.escape(process.execPath)} --no-env-file --no-install ${Bun.$.escape(entry)}`,
  ]
}

export const sshServerAt = Effect.fnUntraced(function* (database?: string) {
  const fs = yield* FileSystem.FileSystem
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const directory = yield* fs.makeTempDirectoryScoped({ directory: '/tmp', prefix: 'sshd-' })
  const hostKey = join(directory, 'host')
  const identityFile = join(directory, 'client')
  const trust = yield* fs.makeTempDirectoryScoped({ directory, prefix: 'trust-' })
  const knownHosts = join(trust, 'known_hosts')
  const config = join(directory, 'sshd_config')

  yield* makeKey(hostKey)

  yield* makeKey(identityFile)

  const port = loopbackPort()
  const host = '127.0.0.1'
  const route = { user: userInfo().username, host, port, identityFile, knownHosts }

  const publicKey = (file: string) =>
    Effect.map(fs.readFileString(`${file}.pub`), (key) => `[${host}]:${port} ${key}`)

  const correct = yield* publicKey(hostKey)
  const changed = yield* publicKey(identityFile)

  yield* fs.writeFileString(knownHosts, correct, { mode: 0o600 })

  yield* fs.writeFileString(
    config,
    [
      `ListenAddress ${host}:${port}`,
      `HostKey ${hostKey}`,
      `AuthorizedKeysFile ${identityFile}.pub`,
      `AllowUsers ${route.user}`,
      'PidFile none',
      'AuthenticationMethods publickey',
      'UsePAM no',
      'StrictModes no',
      ...session(directory, database),
      'AllowTcpForwarding local',
      'AllowStreamLocalForwarding local',
      'AllowAgentForwarding no',
      'X11Forwarding no',
    ].join('\n') + '\n',
  )

  const sshd = yield* spawner.spawn(
    ChildProcess.make('/usr/sbin/sshd', ['-D', '-e', '-f', config], {
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'pipe',
      forceKillAfter: '2 seconds',
    }),
  )

  const listening = yield* Deferred.make<void>()

  const diagnostics = yield* sshd.stderr.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.tap((line) =>
      line.includes('Server listening on') ? Deferred.succeed(listening, undefined) : Effect.void,
    ),
    Stream.runFold(
      (): string | undefined => undefined,
      (reason, line) => reason ?? startupFailures.find(([pattern]) => pattern.test(line))?.[1],
    ),
    Effect.forkScoped,
  )

  const failed = Effect.gen(function* () {
    const status = yield* sshd.exitStatus
    const reason = yield* Fiber.join(diagnostics)
    const exit = status._tag === 'Exited' ? `exit code ${status.code}` : status.signal

    return yield* Effect.die(`The disposable sshd could not listen: ${reason ?? exit}`)
  })

  yield* Deferred.await(listening).pipe(Effect.raceFirst(failed))

  return { route, correct, changed }
})

export const sshServer = sshServerAt()

const discovery = (
  { args, options }: ChildProcess.StandardCommand,
  databases: ReadonlyMap<number, string>,
) => {
  const database = databases.get(Number(args[args.indexOf('-p') + 1]))

  return (
    database &&
    ChildProcess.make(
      process.execPath,
      ['--no-env-file', '--no-install', join(import.meta.dir, 'node-info.fixture.ts')],
      {
        ...options,
        env: {
          HARNESS_DATABASE: database,
          SSH_CONNECTION: 'fixture',
          SSH_ORIGINAL_COMMAND: String(args.at(-1)),
        },
      },
    )
  )
}

export const forwarding = Effect.fnUntraced(function* (
  { command, args, options }: ChildProcess.StandardCommand,
  ...flags: ReadonlyArray<'stubborn'>
) {
  const program = args.indexOf('/usr/bin/ssh')
  const [path, remote] = String(args[args.indexOf('-L') + 1]).split(':')

  if (program === -1 || !path || !remote) {
    return yield* Effect.die('Expected a private local forward')
  }

  const forward = ChildProcess.make(
    command,
    [
      ...args.slice(0, program),
      process.execPath,
      join(import.meta.dir, 'ssh-forward.fixture.ts'),
      path,
      remote,
      ...flags,
    ],
    options,
  )

  return { forward, path }
})

export const capture = (databases: ReadonlyMap<number, string> = new Map()) => {
  const tunnels: Array<{ child: ChildProcessSpawner.ChildProcessHandle; path: string }> = []

  const observe = (spawner: ChildProcessSpawner.ChildProcessSpawner['Service']) =>
    ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        if (command._tag !== 'StandardCommand') {
          return yield* Effect.die('Expected the system SSH client')
        }

        if (command.command === '/usr/bin/ssh') {
          const lookup = real ? command : discovery(command, databases)

          return yield* lookup ? spawner.spawn(lookup) : Effect.die('Unexpected SSH command')
        }

        const { forward, path } = yield* forwarding(command)
        const child = yield* spawner.spawn(real ? command : forward)

        tunnels.push({ child, path })

        return child
      }),
    )

  return { tunnels, observe }
}
