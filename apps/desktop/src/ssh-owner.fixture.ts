import { BunRuntime, BunServices } from '@effect/platform-bun'
import { Console, Effect, FileSystem, Schema } from 'effect'
import { ChildProcessSpawner } from 'effect/process'

import { SshRoute } from './ssh-pairing.ts'
import { capture, forwarding } from './ssh-server.fixture.ts'
import { openTunnel } from './ssh-tunnel.ts'

const destination = Schema.fromJsonString(
  Schema.Struct({ ssh: SshRoute, server: Schema.Struct({ socket: Schema.String }) }),
)

const stubborn = (spawner: ChildProcessSpawner.ChildProcessSpawner['Service']) =>
  ChildProcessSpawner.make((command) =>
    command._tag === 'StandardCommand'
      ? Effect.flatMap(forwarding(command, 'stubborn'), ({ forward }) => spawner.spawn(forward))
      : Effect.die('Expected the system SSH client'),
  )

const owner = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const input = yield* Schema.decodeUnknownEffect(destination)(process.argv[2])
  const directory = yield* fs.makeTempDirectoryScoped({ directory: '/tmp', prefix: 'owner-' })
  const tunnel = yield* openTunnel(input, directory)

  yield* Console.log(tunnel.socket)

  return yield* tunnel.exited
}).pipe(
  Effect.updateService(
    ChildProcessSpawner.ChildProcessSpawner,
    process.argv[3] === 'stubborn' ? stubborn : capture().observe,
  ),
  Effect.scoped,
  Effect.provide(BunServices.layer),
)

BunRuntime.runMain(owner, { disableErrorReporting: true })
