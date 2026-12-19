import { BunRuntime, BunServices } from '@effect/platform-bun'
import { Effect } from 'effect'

import { runLocalServer } from './local-server.ts'
import { runPreviewServer } from './preview-server.ts'

const program = Bun.argv.includes('--demo') ? runPreviewServer(false) : runLocalServer

BunRuntime.runMain(program.pipe(Effect.scoped, Effect.provide(BunServices.layer)))
