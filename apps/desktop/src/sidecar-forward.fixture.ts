import { BunRuntime, BunServices } from '@effect/platform-bun'
import { Effect } from 'effect'
import { ChildProcessSpawner } from 'effect/process'

import { sidecarSession } from './sidecar-session.ts'
import { forwarding } from './ssh-server.fixture.ts'

BunRuntime.runMain(
  sidecarSession.pipe(
    Effect.updateService(ChildProcessSpawner.ChildProcessSpawner, (real) =>
      ChildProcessSpawner.make((command) =>
        command._tag === 'StandardCommand' && command.args.includes('/usr/bin/ssh')
          ? Effect.flatMap(forwarding(command), ({ forward }) => real.spawn(forward))
          : real.spawn(command),
      ),
    ),
    Effect.scoped,
    Effect.provide(BunServices.layer),
  ),
  { disableErrorReporting: true },
)
