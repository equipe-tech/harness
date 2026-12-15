import { BunRuntime, BunServices } from '@effect/platform-bun'
import { Effect } from 'effect'

import { sidecarSession } from './sidecar-session.ts'

BunRuntime.runMain(sidecarSession.pipe(Effect.scoped, Effect.provide(BunServices.layer)), {
  disableErrorReporting: true,
})
