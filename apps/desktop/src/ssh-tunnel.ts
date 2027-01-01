import { join } from 'node:path'

import { inspectUserFile } from '@harness/server/private-file'
import { ByteSize, Effect, Fiber, FileSystem, Schedule, Stream } from 'effect'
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

export const spawnSsh = Effect.fnUntraced(
  function* (ssh: typeof SshRoute.Type, channel: Channel) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

    yield* inspectUserFile(ssh.knownHosts, false).pipe(
      Effect.filterOrFail((info) => info !== undefined),
      Effect.mapError(() => new SshError({ reason: 'Configuration' })),
    )

    const child = yield* spawner.spawn(command(ssh, channel))

    const diagnostics = yield* Stream.limitBytes(
      child.stderr,
      ByteSize.bytes(65_536),
      () => Stream.empty,
    ).pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runFold(
        (): SshError['reason'] => 'Connection',
        (reason, line) => (reason === 'Connection' ? failure(line) : reason),
      ),
      Effect.forkScoped,
    )

    return { child, reason: Fiber.join(diagnostics) }
  },
  Effect.catchTag('PlatformError', () => Effect.fail(unavailable())),
)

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
