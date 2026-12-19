import { Console, Effect } from 'effect'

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

  const server = yield* serveWorkspace({
    port: yield* serverPort,
    workspace: previewWorkspace,
    folders: previewProjectFolders,
    sources: previewMentionSources,
    github: previewGitHub,
    repositories: previewGitHubRepositories,
  })

  if (!quiet) {
    yield* Console.log(`Harness preview: ${server.url}`)
  }

  return yield* Effect.never
}, Effect.scoped)
