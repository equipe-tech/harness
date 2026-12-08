import type { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadDeletion as ThreadDeletionImpact } from '@harness/contracts/workspace-rpc'
import type { WorktreeOutcome } from '@harness/contracts/workspace-rpc'
import { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, FileSystem, Layer } from 'effect'

import { coordinatorThread, lockedCatalogWrite } from './thread-archive.ts'
import { ThreadExecution } from './thread-execution.ts'
import { WorktreeReclaim } from './worktree-reclaim.ts'

export class ThreadDeletion extends Context.Service<
  ThreadDeletion,
  {
    readonly impact: (id: ThreadId) => Effect.Effect<ThreadDeletionImpact, WorkspaceError>
    readonly remove: (id: ThreadId) => Effect.Effect<WorktreeOutcome, WorkspaceError>
  }
>()('@harness/server/ThreadDeletion') {
  static readonly readOnly = Layer.succeed(ThreadDeletion, {
    impact: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
    remove: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
  })
}

const unavailable = () => new WorkspaceError({ reason: 'Unavailable' })

export const threadDeletionLayer = (database: string) =>
  Layer.effect(
    ThreadDeletion,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const catalog = yield* ThreadCatalog
      const execution = yield* ThreadExecution
      const worktrees = yield* WorktreeReclaim

      const coordinator = (id: ThreadId) =>
        coordinatorThread(id).pipe(Effect.provideService(ThreadCatalog, catalog))

      const impact = (id: ThreadId) =>
        Effect.gen(function* () {
          const thread = yield* coordinator(id)

          const members = yield* catalog.deletions
            .withWorkers(id)
            .pipe(Effect.mapError(unavailable))

          return {
            workers: Math.max(0, members.length - 1),
            worktree: yield* worktrees.deletionImpact(thread, members),
          }
        })

      const remove = (id: ThreadId) =>
        Effect.gen(function* () {
          const thread = yield* coordinator(id)

          const removed = yield* lockedCatalogWrite(
            database,
            id,
            catalog.deletions.remove(id),
          ).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(ThreadCatalog, catalog),
          )

          yield* execution.closeCommandSessions(removed)

          return yield* worktrees.discard(thread)
        })

      return ThreadDeletion.of({ impact, remove })
    }),
  )
