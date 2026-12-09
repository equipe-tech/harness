import type { SearchFiles } from '@harness/contracts/mention-sources'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { makeFileSearch, rankedPathList } from '@harness/tools/files'
import { Context, Effect, Layer, Option, Semaphore } from 'effect'

import { branchExists, branchFiles } from './git-checkout.ts'
import { existingWorktree, listedProject } from './thread-creation.ts'
import { unavailable } from './workspace-unavailable.ts'
import { WorktreeReclaim } from './worktree-reclaim.ts'

const fileSearchLimit = 50

const fileSearchConcurrency = 2

export class MentionSources extends Context.Service<
  MentionSources,
  {
    readonly searchFiles: (
      request: SearchFiles,
    ) => Effect.Effect<ReadonlyArray<string>, WorkspaceError>
  }
>()('@harness/server/MentionSources') {
  static readonly unavailable = Layer.succeed(MentionSources, {
    searchFiles: () => Effect.fail(new WorkspaceError({ reason: 'Unavailable' })),
  })
}

const inBranch = (project: string, branch: string, query: string) =>
  Effect.gen(function* () {
    if (!(yield* branchExists(project, branch))) {
      return yield* new WorkspaceError({ reason: 'NotFound' })
    }

    const files = yield* branchFiles(project, branch).pipe(Effect.mapError(unavailable))

    return rankedPathList(files, query, fileSearchLimit)
  })

export const mentionSourcesLayer = Layer.effect(
  MentionSources,
  Effect.gen(function* () {
    const catalog = yield* ThreadCatalog
    const reclaim = yield* WorktreeReclaim
    const search = yield* makeFileSearch

    const searches = yield* Semaphore.make(fileSearchConcurrency)

    const inDirectory = (directory: string, query: string) =>
      search(directory, query, fileSearchLimit).pipe(Effect.mapError(unavailable))

    const inWorktree = (project: string, path: string, query: string) =>
      reclaim.exclusive(
        existingWorktree(catalog, reclaim, project, path).pipe(
          Effect.flatMap((directory) => inDirectory(directory, query)),
        ),
      )

    const selected = ({ scope, query }: SearchFiles) =>
      Effect.gen(function* () {
        if (scope._tag === 'Thread') {
          const found = yield* catalog.find(scope.id).pipe(Effect.mapError(unavailable))

          if (Option.isNone(found)) {
            return yield* new WorkspaceError({ reason: 'NotFound' })
          }

          const { cwd, project } = found.value

          return project === null || project === cwd
            ? yield* inDirectory(cwd, query)
            : yield* inWorktree(project, cwd, query)
        }

        const { project, checkout } = scope

        yield* listedProject(catalog, project)

        switch (checkout._tag) {
          case 'Current':
            return yield* inDirectory(project, query)
          case 'Worktree':
            return yield* inWorktree(project, checkout.path, query)
          case 'Branch':
            return yield* inBranch(project, checkout.branch, query)
          case 'NewWorktree':
            return yield* inBranch(project, checkout.base, query)
        }
      })

    return MentionSources.of({
      searchFiles: (request) => searches.withPermits(1)(selected(request)),
    })
  }),
)
