import type { ThreadId } from '@harness/contracts/ids'
import {
  ThreadDeletion as ThreadDeletionImpact,
  WorkspaceError,
} from '@harness/contracts/workspace-rpc'
import type { WorktreeOutcome } from '@harness/contracts/workspace-rpc'
import { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, FileSystem, Layer, Schema } from 'effect'

import { TraceRetention } from './server-trace.ts'
import { coordinatorThread, lockedCatalogWrite, withWorkerLocks } from './thread-archive.ts'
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

const sameDeletion = Schema.toEquivalence(ThreadDeletionImpact)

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
          const members = yield* catalog.deletions.snapshot(id).pipe(Effect.mapError(unavailable))

          const unplaced =
            members.length === 0 &&
            (yield* catalog.deletions.failedStart(id).pipe(Effect.mapError(unavailable)))

          const { worktree, pending } = unplaced
            ? { worktree: null, pending: null }
            : yield* worktrees.planDiscard(
                yield* coordinator(id),
                members.map((member) => member.id),
              )

          const revision = new Bun.CryptoHasher('sha256')
            .update(JSON.stringify([id, members, pending]))
            .digest('hex')

          const impact: ThreadDeletionImpact = {
            revision,
            workers: Math.max(0, members.length - 1),
            worktree,
          }

          return { members, impact, pending }
        })

      const impact = (id: ThreadId) => impactOf(id).pipe(Effect.map(({ impact }) => impact))

      const remove = (id: ThreadId, confirmed: ThreadDeletionImpact) =>
        Effect.gen(function* () {
          const { members, impact, pending } = yield* impactOf(id)

          if (!sameDeletion(impact, confirmed)) {
            return yield* new WorkspaceError({ reason: 'DeletionChanged' })
          }

          const removed = yield* lockedCatalogWrite(
            database,
            id,
            withWorkerLocks(
              database,
              id,
              members.map((member) => member.id),
              Effect.andThen(
                execution.releaseTaskWorktrees?.(id) ?? Effect.void,
                catalog.deletions.remove(id, members, pending),
              ),
            ),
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
