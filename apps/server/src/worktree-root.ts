import { dirname } from 'node:path'

import type { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Effect } from 'effect'

import { unavailable } from './workspace-unavailable.ts'

export const placementRoot = (
  catalog: ThreadCatalog['Service'],
  worktrees: (project: string) => string,
  project: string,
  path: string,
) => {
  const root = worktrees(project)

  return dirname(path) === root
    ? Effect.succeed(root)
    : catalog.storage
        .placement(project, path)
        .pipe(Effect.map(worktrees), Effect.mapError(unavailable))
}
