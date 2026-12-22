import { Clock, Console, Effect, Layer } from 'effect'

import { serverPort } from './local-server.ts'
import { serveWorkspace } from './server.ts'

export const runPreviewServer = Effect.fnUntraced(function* (quiet: boolean) {
  const {
    previewGitHub,
    previewGitHubRepositories,
    previewMentionSources,
    previewProjectFolders,
    previewWorkspace,
  } = yield* Effect.promise(() => import('./preview-workspace.ts'))

  const { previewPullRequests } = yield* Effect.promise(() => import('./preview-pull-requests.ts'))

  const server = yield* serveWorkspace({
    port: yield* serverPort,
    workspace: previewWorkspace,
    folders: previewProjectFolders,
    sources: previewMentionSources,
    github: previewGitHub,
    repositories: previewGitHubRepositories,
    pullRequests: previewPullRequests(yield* Clock.currentTimeMillis).pipe(
      Layer.provide(previewWorkspace),
    ),
  })

  if (!quiet) {
    yield* Console.log(`Harness preview: ${server.url}`)
  }

  return yield* Effect.never
}, Effect.scoped)
