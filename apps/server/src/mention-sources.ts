import type {
  ListSkills,
  MentionScope,
  SearchFiles,
  SkillSummary,
} from '@harness/contracts/mention-sources'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { makeFileSearch } from '@harness/tools/files'
import { Context, Effect, FileSystem, Layer, Option } from 'effect'

import { listSkills } from './skills.ts'
import { existingWorktree, listedProject } from './thread-creation.ts'
import { unavailable } from './workspace-unavailable.ts'
import { WorktreeReclaim } from './worktree-reclaim.ts'

const fileSearchLimit = 50

export class MentionSources extends Context.Service<
  MentionSources,
  {
    readonly searchFiles: (
      request: SearchFiles,
    ) => Effect.Effect<ReadonlyArray<string>, WorkspaceError>
    readonly listSkills: (
      request: ListSkills,
    ) => Effect.Effect<ReadonlyArray<SkillSummary>, WorkspaceError>
  }
>()('@harness/server/MentionSources') {
  static readonly unavailable = Layer.succeed(MentionSources, {
    searchFiles: () => Effect.fail(new WorkspaceError({ reason: 'Unavailable' })),
    listSkills: () => Effect.fail(new WorkspaceError({ reason: 'Unavailable' })),
  })
}

export const mentionSourcesLayer = (home: string) =>
  Layer.effect(
    MentionSources,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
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
        listSkills: ({ scope }) =>
          selectedDirectory(scope).pipe(
            Effect.flatMap((directory) =>
              listSkills(
                fs,
                directory,
                home,
                scope._tag === 'NewChat' ? scope.checkout : undefined,
              ),
            ),
            Effect.map((skills) =>
              skills.map(({ name, description, source }) => ({ name, description, source })),
            ),
          ),
      })
    }),
  )
