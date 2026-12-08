import { BunRuntime, BunServices } from '@effect/platform-bun'
import { Console, Effect } from 'effect'

import { runLocalServer, serverPort } from './local-server.ts'
import { previewGitHub, previewProjectFolders, previewWorkspace } from './preview-workspace.ts'
import { serveWorkspace } from './server.ts'

const preview = Effect.gen(function* () {
  const server = yield* serveWorkspace({
    port: yield* serverPort,
    workspace: previewWorkspace,
    folders: previewProjectFolders,
    github: previewGitHub,
  })

  yield* Console.log(`Harness preview: ${server.url}`)

  return yield* Effect.never
})

const program = Effect.gen(function* () {
  if (Bun.argv.includes('--demo')) {
    return yield* preview
  }

  return yield* runLocalServer
})

BunRuntime.runMain(program.pipe(Effect.scoped, Effect.provide(BunServices.layer)))
