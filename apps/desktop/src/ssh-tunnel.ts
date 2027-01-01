import { join } from 'node:path'

import { inspectUserFile } from '@harness/server/private-file'
import { Effect, Fiber, FileSystem, Schedule, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

import { SshError } from './ssh-pairing.ts'
import type { sshDestination } from './ssh-pairing.ts'

type Destination = Effect.Success<ReturnType<typeof sshDestination>>

const command = ({ ssh, server }: Destination, socket: string) =>
  ChildProcess.make(
    '/usr/bin/ssh',
    [
      '-F',
      'none',
      '-S',
      'none',
      '-nNT',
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
      '-L',
      `${socket}:${server.socket}`,
      '--',
      `${ssh.user}@${ssh.host}`,
    ],
    {
      env: { LC_ALL: 'C' },
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'pipe',
      detached: false,
      forceKillAfter: '2 seconds',
    },
  )

const failure = (line: string): SshError['reason'] => {
  if (
    /host key verification failed|host identification has changed|revoked host key/iu.test(line)
  ) {
    return 'HostKey'
  }

  if (
    /permission denied \([^)]+\)|^load key |^no such identity:|^warning: identity file /iu.test(
      line,
    )
  ) {
    return 'Authentication'
  }

  return /timed out/iu.test(line) ? 'Timeout' : 'Connection'
}

const unavailable = () => new SshError({ reason: 'Connection' })

export const openTunnel = Effect.fnUntraced(
  function* (destination: Destination, directory: string) {
    const fs = yield* FileSystem.FileSystem
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const socket = join(directory, crypto.randomUUID())

    yield* inspectUserFile(destination.ssh.knownHosts, false).pipe(
      Effect.filterOrFail((info) => info !== undefined),
      Effect.mapError(() => new SshError({ reason: 'Configuration' })),
    )

    const child = yield* spawner.spawn(command(destination, socket))

    const diagnostics = yield* child.stderr.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runFold(
        (): SshError['reason'] => 'Connection',
        (reason, line) => (reason === 'Connection' ? failure(line) : reason),
      ),
      Effect.forkScoped,
    )

    const exited = Effect.gen(function* () {
      yield* child.exitStatus

      return yield* new SshError({ reason: yield* Fiber.join(diagnostics) })
    }).pipe(Effect.catchTag('PlatformError', () => Effect.fail(unavailable())))

    const ready = fs.stat(socket).pipe(
      Effect.retry({
        while: (error) => error.reason._tag === 'NotFound',
        schedule: Schedule.spaced('20 millis'),
      }),
      Effect.raceFirst(exited),
    )

    if ((yield* ready).type !== 'Socket') {
      return yield* unavailable()
    }

    return { socket, exited }
  },
  Effect.timeout('12 seconds'),
  Effect.catchTags({
    TimeoutError: () => Effect.fail(new SshError({ reason: 'Timeout' })),
    PlatformError: () => Effect.fail(unavailable()),
  }),
)
