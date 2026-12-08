import type { MentionScope, SearchFiles } from '@harness/contracts/mention-sources'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { makeFileSearch } from '@harness/tools/files'
import { Context, Effect, Layer, Option } from 'effect'

import { existingWorktree, listedProject } from './thread-creation.ts'
import { WorktreeReclaim } from './worktree-reclaim.ts'

export const fileSearchLimit = 50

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

const unavailable = () => new WorkspaceError({ reason: 'Unavailable' })

export const mentionSourcesLayer = Layer.effect(
  MentionSources,
  Effect.gen(function* () {
    const catalog = yield* ThreadCatalog
    const reclaim = yield* WorktreeReclaim
    const search = yield* makeFileSearch

    const selectedDirectory = (scope: MentionScope) =>
      Effect.gen(function* () {
        if (scope._tag === 'Thread') {
          const thread = yield* catalog.find(scope.id).pipe(Effect.mapError(unavailable))

          return yield* Option.match(thread, {
            onNone: () => Effect.fail(new WorkspaceError({ reason: 'NotFound' })),
            onSome: ({ cwd }) => Effect.succeed(cwd),
          })
        }

        yield* listedProject(catalog, scope.project)

        return scope.checkout._tag === 'Worktree'
          ? yield* existingWorktree(catalog, reclaim, scope.project, scope.checkout.path)
          : scope.project
      })

    return MentionSources.of({
      searchFiles: ({ scope, query }) =>
        selectedDirectory(scope).pipe(
          Effect.flatMap((directory) =>
            search(directory, query, fileSearchLimit).pipe(Effect.mapError(unavailable)),
          ),
        ),
    })
  }),
)
