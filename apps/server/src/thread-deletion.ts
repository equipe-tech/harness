import type { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadDeletion as ThreadDeletionImpact } from '@harness/contracts/workspace-rpc'
import type { WorktreeOutcome } from '@harness/contracts/workspace-rpc'
import { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, FileSystem, Layer } from 'effect'

import { TraceRetention } from './server-trace.ts'
import { coordinatorThread, lockedCatalogWrite } from './thread-archive.ts'
import { ThreadExecution } from './thread-execution.ts'
import { unavailable } from './workspace-unavailable.ts'
import { WorktreeReclaim } from './worktree-reclaim.ts'

export class ThreadDeletion extends Context.Service<
  ThreadDeletion,
  {
    readonly impact: (id: ThreadId) => Effect.Effect<ThreadDeletionImpact, WorkspaceError>
    readonly remove: (
      id: ThreadId,
      confirmed: ThreadDeletionImpact,
    ) => Effect.Effect<WorktreeOutcome, WorkspaceError>
  }
>()('@harness/server/ThreadDeletion') {
  static readonly readOnly = Layer.succeed(ThreadDeletion, {
    impact: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
    remove: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
  })
}

const worktreeScope = (worktree: ThreadDeletionImpact['worktree']) =>
  worktree === null
    ? null
    : `${worktree.state} ${[...worktree.losses].sort().join(',')} ${worktree.path}`

const sameDeletion = (current: ThreadDeletionImpact, confirmed: ThreadDeletionImpact) =>
  current.workers === confirmed.workers &&
  worktreeScope(current.worktree) === worktreeScope(confirmed.worktree)

const keptOutcome = (worktree: ThreadDeletionImpact['worktree']): WorktreeOutcome =>
  worktree === null || worktree.state === 'Removable'
    ? { _tag: 'None' }
    : { _tag: 'Kept', path: worktree.path, reason: worktree.state }

export const threadDeletionLayer = (database: string) =>
  Layer.effect(
    ThreadDeletion,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const catalog = yield* ThreadCatalog
      const execution = yield* ThreadExecution
      const worktrees = yield* WorktreeReclaim
      const retention = yield* TraceRetention

      const coordinator = (id: ThreadId) =>
        coordinatorThread(id).pipe(Effect.provideService(ThreadCatalog, catalog))

      const impactOf = (id: ThreadId) =>
        Effect.gen(function* () {
          const thread = yield* coordinator(id)

          const members = yield* catalog.deletions
            .withWorkers(id)
            .pipe(Effect.mapError(unavailable))

          const impact: ThreadDeletionImpact = {
            workers: Math.max(0, members.length - 1),
            worktree: yield* worktrees.deletionImpact(thread, members),
          }

          return { thread, impact }
        })

      const impact = (id: ThreadId) => impactOf(id).pipe(Effect.map(({ impact }) => impact))

      const remove = (id: ThreadId, confirmed: ThreadDeletionImpact) =>
        Effect.gen(function* () {
          const { thread, impact } = yield* impactOf(id)

          if (!sameDeletion(impact, confirmed)) {
            return yield* new WorkspaceError({ reason: 'DeletionChanged' })
          }

          const pending = worktrees.pendingDiscard(thread, impact.worktree)

          const removed = yield* lockedCatalogWrite(
            database,
            id,
            catalog.deletions.remove(id, pending),
          ).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(ThreadCatalog, catalog),
          )

          yield* execution.closeCommandSessions(removed)

          yield* retention.forgetThreads(removed)

          return pending === null ? keptOutcome(impact.worktree) : yield* worktrees.discard(pending)
        }).pipe(worktrees.exclusive)

      return ThreadDeletion.of({ impact, remove })
    }),
  )
