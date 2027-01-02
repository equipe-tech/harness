import { join } from 'node:path'

import { inspectUserFile } from '@harness/server/private-file'
import { Data, Effect, Fiber, FileSystem, Predicate, Schedule, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

import { SshError } from './ssh-pairing.ts'
import type { SshRoute } from './ssh-pairing.ts'

type Destination = {
  readonly ssh: typeof SshRoute.Type
  readonly server: { readonly socket: string }
}

type Channel =
  | { readonly forward: string }
  | { readonly command: string; readonly input?: ChildProcess.CommandInput }

const command = (ssh: typeof SshRoute.Type, channel: Channel) =>
  ChildProcess.make(
    '/usr/bin/ssh',
    [
      '-F',
      'none',
      '-S',
      'none',
      'forward' in channel ? '-nNT' : '-T',
      '-a',
      '-x',
      '-oBatchMode=yes',
      '-oIdentitiesOnly=yes',
      '-oIdentityAgent=none',
      '-oPreferredAuthentications=publickey',
      `-oIdentityFile=${ssh.identityFile}`,
      '-oStrictHostKeyChecking=yes',
      '-oUpdateHostKeys=no',
      '-oGlobalKnownHostsFile=/dev/null',
      `-oUserKnownHostsFile=${ssh.knownHosts}`,
      '-oExitOnForwardFailure=yes',
      '-oStreamLocalBindUnlink=no',
      '-oConnectTimeout=10',
      '-oServerAliveInterval=10',
      '-oServerAliveCountMax=3',
      '-p',
      String(ssh.port),
      ...('forward' in channel ? ['-L', channel.forward] : []),
      '--',
      `${ssh.user}@${ssh.host}`,
      ...('command' in channel ? [channel.command] : []),
    ],
    {
      env: { LC_ALL: 'C' },
      stdin: 'forward' in channel ? 'ignore' : (channel.input ?? 'ignore'),
      stdout: 'forward' in channel ? 'ignore' : 'pipe',
      stderr: 'pipe',
      detached: false,
      forceKillAfter: '2 seconds',
    },
  )

const endWithParent = `exec 3<&0 </dev/null
{
  while read -r _ <&3; do :; done
  self=$(exec /bin/sh -c 'echo "$PPID"')
  for signal in TERM KILL; do
    [ "$(/bin/ps -o ppid= -p "$self")" -eq "$$" ] && kill -s "$signal" "$$" && /bin/sleep 2
  done
} >/dev/null 2>&1 &
exec "$@" 3<&-`

const endingWithParent = ({ command, args, options }: ChildProcess.StandardCommand) =>
  ChildProcess.make('/bin/sh', ['-c', endWithParent, 'harness-ssh', command, ...args], {
    ...options,
    stdin: 'pipe',
  })

const severity = { Connection: 0, Timeout: 1, Authentication: 2, HostKey: 3 } as const

type Diagnosis = keyof typeof severity

const worse = (known: Diagnosis, found: Diagnosis) =>
  severity[found] > severity[known] ? found : known

const failure = (line: string): Diagnosis => {
  if (
    /host key verification failed|host identification has changed|revoked host key/iu.test(line)
  ) {
    return 'HostKey'
  }

  if (
    /permission denied \([^)]+\)|too many authentication failures|^load key |^no such identity:|^warning: identity file /iu.test(
      line,
    )
  ) {
    return 'Authentication'
  }

  return /timed out/iu.test(line) ? 'Timeout' : 'Connection'
}

const stderrLineBytes = 4096

const classifyStderr = (stderr: ChildProcessSpawner.ChildProcessHandle['stderr']) =>
  Effect.suspend(() => {
    const line = new Uint8Array(stderrLineBytes)
    const decoder = new TextDecoder()
    let length = 0

    const classifyLine = () =>
      length === 0 ? 'Connection' : failure(decoder.decode(line.subarray(0, length)))

    return stderr.pipe(
      Stream.runFold(
        (): Diagnosis => 'Connection',
        (reason, chunk) => {
          let worst = reason

          for (const byte of chunk) {
            if (byte === 10 || byte === 13) {
              worst = worse(worst, classifyLine())

              length = 0
            } else if (length < line.length) {
              line[length] = byte

              length += 1
            }
          }

          return worst
        },
      ),
      Effect.map((reason) => worse(reason, classifyLine())),
    )
  })

const unavailable = () => new SshError({ reason: 'Connection' })

export const spawnSsh = Effect.fnUntraced(
  function* (ssh: typeof SshRoute.Type, channel: Channel) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

    yield* inspectUserFile(ssh.knownHosts, false).pipe(
      Effect.filterOrFail((info) => info !== undefined),
      Effect.mapError(() => new SshError({ reason: 'Configuration' })),
    )

    const program = command(ssh, channel)
    const child = yield* spawner.spawn('forward' in channel ? endingWithParent(program) : program)

    const diagnostics = yield* classifyStderr(child.stderr).pipe(Effect.forkScoped)

    return { child, reason: Fiber.join(diagnostics) }
  },
  Effect.catchTag('PlatformError', () => Effect.fail(unavailable())),
)

class NotAccepting extends Data.TaggedError('NotAccepting') {}

const notAccepting = new Set<unknown>(['ENOENT', 'ECONNREFUSED'])

const acceptsConnections = (socket: string) =>
  Effect.tryPromise({
    try: async () => {
      const connection = await Bun.connect({ unix: socket, socket: { data: () => undefined } })

      connection.end()
    },
    catch: (error) =>
      Predicate.hasProperty(error, 'code') && notAccepting.has(error.code)
        ? new NotAccepting()
        : unavailable(),
  })

export const openTunnel = Effect.fnUntraced(
  function* (destination: Destination, directory: string) {
    const fs = yield* FileSystem.FileSystem
    const socket = join(directory, crypto.randomUUID())

    const { child, reason } = yield* spawnSsh(destination.ssh, {
      forward: `${socket}:${destination.server.socket}`,
    })

    const exited = Effect.gen(function* () {
      yield* child.exitStatus

      return yield* new SshError({ reason: yield* reason })
    }).pipe(Effect.catchTag('PlatformError', () => Effect.fail(unavailable())))

    yield* fs.stat(socket).pipe(
      Effect.catchIf(
        ({ reason }) => reason._tag === 'NotFound',
        () => Effect.fail(new NotAccepting()),
      ),
      Effect.filterOrFail(({ type }) => type === 'Socket', unavailable),
      Effect.andThen(acceptsConnections(socket)),
      Effect.retry({
        while: ({ _tag }) => _tag === 'NotAccepting',
        schedule: Schedule.spaced('20 millis'),
      }),
      Effect.raceFirst(exited),
    )

    return { socket, exited }
  },
  Effect.timeout('12 seconds'),
  Effect.catchTags({
    TimeoutError: () => Effect.fail(new SshError({ reason: 'Timeout' })),
    PlatformError: () => Effect.fail(unavailable()),
    NotAccepting: () => Effect.fail(unavailable()),
  }),
)
