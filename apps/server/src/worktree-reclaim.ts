import { isAbsolute, relative } from 'node:path'

import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadDeletion, WorktreeOutcome } from '@harness/contracts/workspace-rpc'
import { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Context, Data, Effect, FileSystem, Layer, Option, Semaphore } from 'effect'

import {
  discardWorktree,
  inspectWorktree,
  removeWorktree,
  restoreWorktree,
} from './git-checkout.ts'
import { worktreeRoot } from './thread-creation.ts'

export class WorktreeRestoreError extends Data.TaggedError('WorktreeRestoreError')<{
  readonly path: string
  readonly cause: unknown
}> {}

type ThreadCheckout = { readonly project: string | null; readonly cwd: string }

export class WorktreeReclaim extends Context.Service<
  WorktreeReclaim,
  {
    readonly reclaim: (thread: ThreadCheckout) => Effect.Effect<WorktreeOutcome>
    readonly restore: (thread: ThreadCheckout) => Effect.Effect<void, WorktreeRestoreError>
    readonly reclaimIdle: Effect.Effect<void>
    readonly deletionImpact: (
      thread: ThreadCheckout,
      deleted: ReadonlyArray<ThreadId>,
    ) => Effect.Effect<ThreadDeletion['worktree']>
    readonly discard: (thread: ThreadCheckout) => Effect.Effect<WorktreeOutcome>
  }
>()('@harness/server/WorktreeReclaim') {}

const kept = (path: string, reason: Extract<WorktreeOutcome, { _tag: 'Kept' }>['reason']) =>
  ({ _tag: 'Kept', path, reason }) as const

const within = (root: string, path: string) => {
  const offset = relative(root, path)

  return offset !== '' && !offset.startsWith('..') && !isAbsolute(offset)
}

const managedProject = (
  worktrees: (project: string) => string,
  { project, cwd }: ThreadCheckout,
) => (project !== null && cwd !== project && within(worktrees(project), cwd) ? project : null)

export const worktreeReclaimLayer = (worktrees: (project: string) => string = worktreeRoot) =>
  Layer.effect(
    WorktreeReclaim,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { archives, deletions } = yield* ThreadCatalog
      const changes = yield* Semaphore.make(1)

      const remove = (project: string, path: string) =>
        Effect.gen(function* () {
          if (!(yield* fs.exists(path))) {
            return { _tag: 'Removed', path } as const
          }

          if (!(yield* archives.worktreeIdle(path))) {
            return kept(path, 'Shared')
          }

          const inspection = yield* inspectWorktree(project, path).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
          )

          if (inspection._tag === 'Held') {
            return kept(path, inspection.reason)
          }

          yield* archives.recordReclaim({
            path,
            project,
            branch: inspection.branch,
            head: inspection.head,
          })

          return yield* removeWorktree(project, path).pipe(
            Effect.as<WorktreeOutcome>({ _tag: 'Removed', path }),
            Effect.catch(() =>
              archives.forgetReclaim(path).pipe(Effect.as(kept(path, 'Unavailable'))),
            ),
          )
        }).pipe(
          Effect.orElseSucceed((): WorktreeOutcome => kept(path, 'Unavailable')),
          changes.withPermits(1),
        )

      const reclaim = (thread: ThreadCheckout) => {
        const project = managedProject(worktrees, thread)

        return project === null
          ? Effect.succeed<WorktreeOutcome>({ _tag: 'None' })
          : remove(project, thread.cwd)
      }

      const restore = (thread: ThreadCheckout) => {
        const project = managedProject(worktrees, thread)
        const path = thread.cwd

        if (project === null) {
          return Effect.void
        }

        return Effect.gen(function* () {
          if (yield* fs.exists(path)) {
            return yield* archives.forgetReclaim(path)
          }

          const saved = yield* archives.reclaimed(path)

          if (Option.isNone(saved) || saved.value.project !== project) {
            return
          }

          yield* restoreWorktree(saved.value).pipe(Effect.provideService(FileSystem.FileSystem, fs))

          yield* archives.forgetReclaim(path)
        }).pipe(
          Effect.mapError((cause) => new WorktreeRestoreError({ path, cause })),
          changes.withPermits(1),
        )
      }

      const reclaimIdle = archives.idleWorktrees.pipe(
        Effect.flatMap((idle) =>
          Effect.forEach(idle, ({ project, path }) => reclaim({ project, cwd: path }), {
            discard: true,
          }),
        ),
        Effect.ignore,
      )

      const deletionImpact = (thread: ThreadCheckout, deleted: ReadonlyArray<ThreadId>) => {
        const project = managedProject(worktrees, thread)
        const path = thread.cwd

        if (project === null) {
          return Effect.succeed(null)
        }

        return Effect.gen(function* () {
          if (!(yield* fs.exists(path))) {
            return null
          }

          if (yield* deletions.otherUsers(path, deleted)) {
            return { path, state: 'Shared' } as const
          }

          const inspection = yield* inspectWorktree(project, path).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
          )

          return { path, state: inspection._tag === 'Held' ? inspection.reason : 'Clean' } as const
        }).pipe(Effect.orElseSucceed(() => ({ path, state: 'Unavailable' }) as const))
      }

      const discard = (thread: ThreadCheckout) => {
        const project = managedProject(worktrees, thread)
        const path = thread.cwd

        if (project === null) {
          return Effect.succeed<WorktreeOutcome>({ _tag: 'None' })
        }

        return Effect.gen(function* () {
          if (yield* deletions.otherUsers(path, [])) {
            return kept(path, 'Shared')
          }

          if (!(yield* fs.exists(path))) {
            yield* archives.forgetReclaim(path)

            return { _tag: 'None' } as const
          }

          const removed = yield* discardWorktree(project, path).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
          )

          if (!removed) {
            return kept(path, 'Unavailable')
          }

          yield* archives.forgetReclaim(path)

          return { _tag: 'Removed', path } as const
        }).pipe(
          Effect.orElseSucceed((): WorktreeOutcome => kept(path, 'Unavailable')),
          changes.withPermits(1),
        )
      }

      return WorktreeReclaim.of({ reclaim, restore, reclaimIdle, deletionImpact, discard })
    }),
  )
