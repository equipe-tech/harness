import { homedir } from 'node:os'
import { basename, join } from 'node:path'

import { BunRuntime, BunServices } from '@effect/platform-bun'
import { Effect } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

import { sidecarSession } from './sidecar-session.ts'

BunRuntime.runMain(
  sidecarSession.pipe(
    Effect.scoped,
    Effect.updateService(ChildProcessSpawner.ChildProcessSpawner, (real) =>
      ChildProcessSpawner.make((command) =>
        command._tag === 'StandardCommand'
          ? real.spawn(ChildProcess.make('/bin/cat', [join(homedir(), basename(command.command))]))
          : Effect.die('Unexpected pipe'),
      ),
    ),
    Effect.provide(BunServices.layer),
  ),
)
