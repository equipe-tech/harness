import { userInfo } from 'node:os'
import { join } from 'node:path'

import { accessTokenFile, serverStateFile } from '@harness/contracts/server-state'
import { localDatabase } from '@harness/server/local-connection'
import { ConfigProvider, Deferred, Effect, FileSystem, Redacted, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

import { node } from '../../server/src/environment-node.fixture.ts'
import { pairSshWorkspace } from './ssh-pairing.ts'

export const sshNode = Effect.fnUntraced(function* (name: string) {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped({ directory: '/tmp', prefix: 'node-' })
  const socket = join(directory, 'server.sock')
  const token = Redacted.make(crypto.randomUUID())
  const server = yield* node(name, crypto.getRandomValues(new Uint8Array(32)), { socket, token })
  const credentials = join(directory, 'pairing')

  const provider = ConfigProvider.layer(
    ConfigProvider.fromEnvRecord({
      HARNESS_DATABASE: join(directory, 'threads.sqlite'),
    }),
  )

  const database = yield* localDatabase.pipe(Effect.provide(provider))
  const state = { socket, pid: process.pid, url: server.target.origin }

  yield* fs.writeFileString(serverStateFile(database), JSON.stringify(state), { mode: 0o600 })

  yield* fs.writeFileString(accessTokenFile(database), Redacted.value(token), { mode: 0o600 })

  yield* pairSshWorkspace(credentials).pipe(Effect.provide(provider))

  return { server, credentials, socket }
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

export const sshServer = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const directory = yield* fs.makeTempDirectoryScoped({ directory: '/tmp', prefix: 'sshd-' })
  const hostKey = join(directory, 'host')
  const identityFile = join(directory, 'client')
  const knownHosts = join(directory, 'known_hosts')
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

  yield* fs.writeFileString(knownHosts, correct)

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
      'MaxSessions 0',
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

  yield* sshd.stderr.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.runForEach((line) =>
      line.includes('Server listening on') ? Deferred.succeed(listening, undefined) : Effect.void,
    ),
    Effect.forkScoped,
  )

  yield* Deferred.await(listening).pipe(
    Effect.raceFirst(
      Effect.andThen(sshd.exitStatus, Effect.die('The disposable sshd could not listen')),
    ),
  )

  return { route, correct, changed }
})
