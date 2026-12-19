import { homedir } from 'node:os'
import { basename, join, relative } from 'node:path'

import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadDeletion, WorktreeOutcome } from '@harness/contracts/workspace-rpc'
import type { PendingDiscard } from '@harness/thread-runtime/thread-deletions'
import { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Context, Data, Effect, FileSystem, Layer, Option, Scope, Semaphore } from 'effect'

import {
  forgetAutomaticBranch,
  releaseAutomaticBranch,
  reopenWorktree,
} from './automatic-branch.ts'
import { within } from './checkout-access.ts'
import { inspectWorktree, isLinkedWorktree, removeWorktree } from './git-checkout.ts'
import type { WorktreeInspection } from './git-checkout.ts'
import { worktreeSnapshot } from './worktree-snapshot.ts'

export const worktreeRoot = (project: string) =>
  join(homedir(), '.harness', 'worktrees', basename(project) || 'project')

class WorktreeRestoreError extends Data.TaggedError('WorktreeRestoreError')<{
  readonly path: string
  readonly cause: unknown
}> {}

type ThreadCheckout = { readonly project: string | null; readonly cwd: string }

type DiscardPlan = {
  readonly worktree: ThreadDeletion['worktree']
  readonly pending: PendingDiscard | null
}

export class WorktreeReclaim extends Context.Service<
  WorktreeReclaim,
  {
    readonly shared: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
    readonly exclusive: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
    readonly linked: (project: string, path: string) => Effect.Effect<boolean>
    readonly reserved: (path: string) => Effect.Effect<boolean>
    readonly reclaim: (thread: ThreadCheckout) => Effect.Effect<WorktreeOutcome>
    readonly restore: <E>(
      thread: ThreadCheckout,
      activate: Effect.Effect<void, E>,
    ) => Effect.Effect<void, WorktreeRestoreError | E>
    readonly reclaimIdle: Effect.Effect<void>
    readonly planDiscard: (
      thread: ThreadCheckout,
      deleted: ReadonlyArray<ThreadId>,
    ) => Effect.Effect<DiscardPlan>
    readonly discard: (pending: PendingDiscard) => Effect.Effect<WorktreeOutcome>
  }
>()('@harness/server/WorktreeReclaim') {}

const kept = (path: string, reason: Extract<WorktreeOutcome, { _tag: 'Kept' }>['reason']) =>
  ({ _tag: 'Kept', path, reason }) as const

const managedProject = (
  worktrees: (project: string) => string,
  { project, cwd }: ThreadCheckout,
) => (project !== null && cwd !== project && within(worktrees(project), cwd) ? project : null)

const unavailableInspection: WorktreeInspection = { _tag: 'Unavailable' }

const concurrentPlacements = 2

export const worktreeReclaimLayer = (worktrees: (project: string) => string = worktreeRoot) =>
  Layer.effect(
    WorktreeReclaim,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { archives, branches, deletions } = yield* ThreadCatalog
      const admission = yield* Semaphore.make(1)
      const placements = yield* Semaphore.make(concurrentPlacements)

      const reserve =
        (permits: number) =>
        <A, E, R>(work: Effect.Effect<A, E, R>) =>
          Effect.scopedWith((scope) =>
            Effect.andThen(
              admission.withPermit(Scope.provide(placements.takeScoped(permits), scope)),
              work,
            ),
          )

      const exclusive = reserve(concurrentPlacements)

      const canonical = (project: string, path: string) =>
        Effect.gen(function* () {
          const root = worktrees(project)
          const real = yield* fs.realPath(path)
          const expected = join(yield* fs.realPath(root), relative(root, path))

          return real === expected ? Option.some(real) : Option.none<string>()
        }).pipe(Effect.orElseSucceed(() => Option.none<string>()))

      const linked = (project: string, path: string) =>
        canonical(project, path).pipe(
          Effect.flatMap(
            Option.match({
              onNone: () => Effect.succeed(false),
              onSome: (real) => isLinkedWorktree(project, real),
            }),
          ),
        )

      const reserved = (path: string) =>
        Effect.all([archives.reclaimed(path), archives.worktreeUsers(path, path)]).pipe(
          Effect.map(([reclaimed, users]) => Option.isSome(reclaimed) || users.length > 0),
          Effect.orElseSucceed(() => true),
        )

      const inspect = (project: string, path: string) =>
        canonical(project, path).pipe(
          Effect.flatMap(
            Option.match({
              onNone: () => Effect.succeed({ real: path, inspection: unavailableInspection }),
              onSome: (real) =>
                inspectWorktree(project, real).pipe(
                  Effect.map((inspection) => ({ real, inspection })),
                ),
            }),
          ),
        )

      const remove = (project: string, path: string) =>
        Effect.gen(function* () {
          if (!(yield* fs.exists(path))) {
            return { _tag: 'Removed', path } as const
          }

          const { real, inspection } = yield* inspect(project, path)
          const users = yield* archives.worktreeUsers(path, real)

          if (
            users.some(
              (user) => user.archivedAt === null || user.cwd !== path || user.project !== project,
            )
          ) {
            return kept(path, 'Shared')
          }

          if (inspection._tag === 'Unavailable') {
            return kept(path, 'Unavailable')
          }

          const [loss] = inspection.losses

          if (loss !== undefined) {
            return kept(path, loss)
          }

          yield* archives.recordReclaim({
            path,
            project,
            branch: inspection.branch,
            head: inspection.head,
          })

          return yield* removeWorktree(project, real, false).pipe(
            Effect.tap(() =>
              releaseAutomaticBranch(branches, project, path, inspection, 'archive'),
            ),
            Effect.as<WorktreeOutcome>({ _tag: 'Removed', path }),
            Effect.catch(() =>
              archives.forgetReclaim(path).pipe(Effect.as(kept(path, 'Unavailable'))),
            ),
          )
        }).pipe(
          Effect.orElseSucceed((): WorktreeOutcome => kept(path, 'Unavailable')),
          exclusive,
        )

      const reclaim = (thread: ThreadCheckout) => {
        const project = managedProject(worktrees, thread)

        return project === null
          ? Effect.succeed<WorktreeOutcome>({ _tag: 'None' })
          : remove(project, thread.cwd)
      }

      const reopen = (project: string, path: string) =>
        Effect.gen(function* () {
          if (yield* fs.exists(path)) {
            if (!(yield* linked(project, path))) {
              return yield* new WorktreeRestoreError({ path, cause: 'Foreign checkout' })
            }

            return yield* archives.forgetReclaim(path)
          }

          const saved = yield* archives.reclaimed(path)

          if (Option.isNone(saved) || saved.value.project !== project) {
            return
          }

          yield* reopenWorktree(branches, saved.value).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
          )

          yield* archives.forgetReclaim(path)
        }).pipe(
          Effect.mapError((cause) =>
            cause instanceof WorktreeRestoreError
              ? cause
              : new WorktreeRestoreError({ path, cause }),
          ),
        )

      const restore = <E>(thread: ThreadCheckout, activate: Effect.Effect<void, E>) => {
        const project = managedProject(worktrees, thread)

        return (
          project === null ? activate : Effect.andThen(reopen(project, thread.cwd), activate)
        ).pipe(exclusive)
      }

      const inspectDiscard = (project: string, path: string, deleted: ReadonlyArray<ThreadId>) =>
        Effect.gen(function* () {
          const { real, inspection } = yield* inspect(project, path)
          const users = yield* archives.worktreeUsers(path, real)

          if (users.some(({ id }) => !deleted.includes(id))) {
            return { state: 'Shared' } as const
          }

          if (!(yield* fs.exists(path))) {
            return { state: 'Missing' } as const
          }

          if (inspection._tag === 'Unavailable') {
            return { state: 'Unavailable' } as const
          }

          const snapshot = yield* worktreeSnapshot(fs, project, real, inspection)

          return { state: 'Removable', real, inspection, ...snapshot } as const
        }).pipe(Effect.orElseSucceed(() => ({ state: 'Unavailable' }) as const))

      const planDiscard = (
        thread: ThreadCheckout,
        deleted: ReadonlyArray<ThreadId>,
      ): Effect.Effect<DiscardPlan> =>
        Effect.gen(function* () {
          const project = managedProject(worktrees, thread)
          const path = thread.cwd

          if (project === null) {
            return { worktree: null, pending: null }
          }

          const result = yield* inspectDiscard(project, path, deleted)

          if (result.state === 'Missing') {
            return { worktree: null, pending: { path, project, losses: [], revision: null } }
          }

          if (result.state !== 'Removable') {
            return { worktree: { path, state: result.state, losses: [] }, pending: null }
          }

          const {
            state,
            inspection: { losses },
            revision,
            changes,
          } = result

          return {
            worktree: {
              path,
              state,
              losses,
              ...(Option.isSome(changes) && { changes: changes.value }),
            },
            pending: { path, project, losses, revision },
          }
        })

      const discard = ({ path, project, losses, revision }: PendingDiscard) =>
        Effect.gen(function* () {
          if (managedProject(worktrees, { project, cwd: path }) === null) {
            return kept(path, 'Unavailable')
          }

          const result = yield* inspectDiscard(project, path, [])

          if (result.state === 'Missing') {
            return { _tag: 'None' } as const
          }

          if (result.state !== 'Removable') {
            return kept(path, result.state)
          }

          const { inspection, real } = result
          const unconfirmed = inspection.losses.find((loss) => !losses.includes(loss))

          if (unconfirmed !== undefined || revision !== result.revision) {
            return kept(path, unconfirmed ?? inspection.losses[0] ?? 'Unavailable')
          }

          return yield* removeWorktree(
            project,
            real,
            inspection.losses.includes('UncommittedChanges'),
          ).pipe(
            Effect.tap(() =>
              releaseAutomaticBranch(branches, project, path, inspection, 'discard'),
            ),
            Effect.as<WorktreeOutcome>({ _tag: 'Removed', path }),
            Effect.orElseSucceed(() => kept(path, 'Unavailable')),
          )
        }).pipe(
          Effect.orElseSucceed((): WorktreeOutcome => kept(path, 'Unavailable')),
          Effect.tap((outcome) =>
            Effect.all([
              deletions.forgetDiscard(path),
              outcome._tag === 'Kept'
                ? Effect.void
                : Effect.andThen(
                    forgetAutomaticBranch(branches, project, path),
                    archives.forgetReclaim(path),
                  ),
            ]).pipe(Effect.ignore),
          ),
        )

      const reclaimIdle = Effect.gen(function* () {
        const pending = yield* deletions.pendingDiscards

        yield* Effect.forEach(pending, (entry) => exclusive(discard(entry)), { discard: true })

        const idle = yield* archives.idleWorktrees

        yield* Effect.forEach(idle, ({ project, path }) => reclaim({ project, cwd: path }), {
          discard: true,
        })
      }).pipe(Effect.ignore)

      return WorktreeReclaim.of({
        shared: reserve(1),
        exclusive,
        linked,
        reserved,
        reclaim,
        restore,
        reclaimIdle,
        planDiscard,
        discard,
      })
    }),
  )
