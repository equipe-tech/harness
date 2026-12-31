import { Clock, Console, Effect, Layer } from 'effect'

import { serverPort } from './local-server.ts'
import { serveWorkspace } from './server.ts'

export const runPreviewServer = Effect.fnUntraced(function* (quiet: boolean) {
  const {
    previewGitHub,
    previewGitHubCli,
    previewGitHubRepositories,
    previewMentionSources,
    previewProjectFolders,
    previewWorkspace,
  } = yield* Effect.promise(() => import('./preview-workspace.ts'))

  const { previewRooms } = yield* Effect.promise(() => import('./preview-rooms.ts'))

  const { previewPullRequests } = yield* Effect.promise(() => import('./preview-pull-requests.ts'))

  const { previewGitHubItems } = yield* Effect.promise(() => import('./preview-github-items.ts'))

  const { previewUsageHistory } = yield* Effect.promise(() => import('./preview-usage.ts'))

  const now = yield* Clock.currentTimeMillis

  const server = yield* serveWorkspace({
    port: yield* serverPort,
    workspace: previewWorkspace,
    rooms: previewRooms(now),
    folders: previewProjectFolders,
    sources: previewMentionSources,
    github: previewGitHub(now),
    gitHubCli: previewGitHubCli,
    repositories: previewGitHubRepositories,
    usageHistory: previewUsageHistory(now),
    previews: previewGitHubItems(now),
    pullRequests: previewPullRequests(now).pipe(Layer.provide(previewWorkspace)),
  })

  if (!quiet) {
    yield* Console.log(`Harness preview: ${server.url}`)
  }

  return yield* Effect.never
}, Effect.scoped)
