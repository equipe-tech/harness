import { BunRuntime, BunServices } from '@effect/platform-bun'
import { Console, Effect } from 'effect'

import { runLocalServer, serverPort } from './local-server.ts'
import { serveWorkspace } from './server.ts'

const preview = Effect.gen(function* () {
  const {
    previewGitHub,
    previewGitHubRepositories,
    previewMentionSources,
    previewProjectFolders,
    previewWorkspace,
  } = yield* Effect.promise(() => import('./preview-workspace.ts'))

  const server = yield* serveWorkspace({
    port: yield* serverPort,
    workspace: previewWorkspace,
    folders: previewProjectFolders,
    sources: previewMentionSources,
    github: previewGitHub,
    repositories: previewGitHubRepositories,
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
