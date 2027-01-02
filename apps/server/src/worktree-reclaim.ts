import { homedir } from 'node:os'
import { basename, join, relative } from 'node:path'

import type { ConfirmedTeam } from '@harness/contracts/coordination'
import type { ThreadId } from '@harness/contracts/ids'
import type {
  CleanStorage,
  StoragePolicy,
  StorageReport,
} from '@harness/contracts/workspace-repair'
import type {
  ThreadDeletion,
  WorktreeOutcome,
  WorkspaceError,
} from '@harness/contracts/workspace-rpc'
import type { PendingDiscard } from '@harness/thread-runtime/thread-deletions'
import { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Context, Data, Effect, FileSystem, Layer, Option, Scope, Semaphore } from 'effect'

import { forgetAutomaticBranch, releaseAutomaticBranch } from './automatic-branch.ts'
import { within } from './checkout-access.ts'
import { makeCheckoutRecovery } from './checkout-recovery.ts'
import { inspectWorktree, isLinkedWorktree } from './git-checkout.ts'
import type { WorktreeInspection } from './git-checkout.ts'
import { releaseRetiredBranch } from './retired-branch.ts'
import { makeWorktreeRemoval } from './worktree-removal.ts'
import { placementRoot } from './worktree-root.ts'
import { worktreeSnapshot } from './worktree-snapshot.ts'
import { archivedCheckout, checkRepository } from './worktree-storage-inspection.ts'
import { makeWorktreeStorage } from './worktree-storage.ts'

export const worktreeRoot = (project: string) =>
  join(homedir(), '.harness', 'worktrees', basename(project) || 'project')

class WorktreeRestoreError extends Data.TaggedError('WorktreeRestoreError')<{
  readonly path: string
  readonly cause: unknown
}> {}

type ThreadCheckout = {
  readonly project: string | null
  readonly cwd: string
}

type ArchivedCheckout = ThreadCheckout & { readonly id: ThreadId }

type DiscardPlan = {
  readonly worktree: ThreadDeletion['worktree']
  readonly pending: PendingDiscard | null
}

export class WorktreeReclaim extends Context.Service<
  WorktreeReclaim,
  {
    readonly recovery: Effect.Success<ReturnType<typeof makeCheckoutRecovery>>
    readonly shared: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
    readonly exclusive: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
    readonly linked: (project: string, path: string) => Effect.Effect<boolean>
    readonly reserved: (path: string) => Effect.Effect<boolean>
    readonly reclaim: (thread: ThreadCheckout) => Effect.Effect<WorktreeOutcome>
    readonly restore: <E>(
      thread: ArchivedCheckout,
      activate: Effect.Effect<void, E>,
      confirmed?: ConfirmedTeam,
    ) => Effect.Effect<void, WorktreeRestoreError | E>
    readonly storage: Effect.Effect<StorageReport, WorkspaceError>
    readonly configure: (policy: StoragePolicy) => Effect.Effect<void, WorkspaceError>
    readonly clean: (request: CleanStorage) => Effect.Effect<void, WorkspaceError>
    readonly scheduled: Effect.Effect<void>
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

const unavailableInspection: WorktreeInspection = { _tag: 'Unavailable' }

const concurrentPlacements = 2

export const worktreeReclaimLayer = (
  worktrees: (project: string) => string = worktreeRoot,
  archiveGraceMs = 0,
) =>
  Layer.effect(
    WorktreeReclaim,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const catalog = yield* ThreadCatalog
      const { archives, branches, deletions } = catalog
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

      const managedProject = Effect.fnUntraced(function* ({ project, cwd }: ThreadCheckout) {
        if (!project || project === cwd) {
          return null
        }

        const root = yield* placementRoot(catalog, worktrees, project, cwd)

        return within(root, cwd) ? project : null
      })

      const canonical = (project: string, path: string) =>
        Effect.gen(function* () {
          const root = yield* placementRoot(catalog, worktrees, project, path)

          if (!within(root, path)) {
            return Option.none<string>()
          }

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

      const removal = yield* makeWorktreeRemoval(fs, catalog.removals)

      const management = makeWorktreeStorage(
        { fs, catalog, worktrees, canonical },
        exclusive,
        removal,
        archiveGraceMs,
      )

      const recovery = yield* makeCheckoutRecovery(catalog, fs, worktrees)

      const reclaim = (thread: ThreadCheckout) =>
        managedProject(thread).pipe(
          Effect.flatMap((project) =>
            project === null
              ? Effect.succeed<WorktreeOutcome>({ _tag: 'None' })
              : management.reclaim({ project, path: thread.cwd }),
          ),
          Effect.orElseSucceed(() => kept(thread.cwd, 'Unavailable')),
        )

      const recoverArchived = Effect.fnUntraced(function* (thread: ArchivedCheckout) {
        const { id, cwd: path, project } = thread

        const stored = yield* Effect.fromOption(yield* catalog.find(id))

        if (stored.cwd !== path || stored.project !== project || stored.archivedAt === null) {
          return yield* new WorktreeRestoreError({ path, cause: 'Changed checkout' })
        }

        return yield* recovery.restoreMissing({ ...stored, id })
      })

      const reopen = (
        project: string,
        thread: ArchivedCheckout,
        confirmed: ConfirmedTeam | undefined,
      ) => {
        const path = thread.cwd

        return Effect.gen(function* () {
          const saved = yield* archives.reclaimed(path)

          if (Option.isSome(saved)) {
            if (saved.value.project !== project) {
              return yield* new WorktreeRestoreError({ path, cause: 'Foreign reclaim record' })
            }

            const prepared = yield* management.reopenSaved(saved.value, thread.id, confirmed)

            return { saved: saved.value, ...prepared }
          }

          if (yield* fs.exists(path)) {
            const real = yield* Effect.fromOption(yield* canonical(project, path))

            yield* checkRepository(fs, project, real)
          } else {
            const created = yield* recoverArchived(thread)

            if (created) {
              const registration = yield* archivedCheckout(fs, thread)
              const observation = { project, path, head: created.head, branch: created.branch }

              return { rollback: management.prepareRollback(observation, registration) }
            }
          }

          return null
        }).pipe(
          Effect.mapError((cause) =>
            cause instanceof WorktreeRestoreError
              ? cause
              : new WorktreeRestoreError({ path, cause }),
          ),
        )
      }

      const restore = <E>(
        thread: ArchivedCheckout,
        activate: Effect.Effect<void, E>,
        confirmed?: ConfirmedTeam,
      ) => {
        return exclusive(
          Effect.uninterruptibleMask((interruptible) =>
            Effect.gen(function* () {
              const project = yield* archives.checkUnarchive(thread.id, confirmed).pipe(
                Effect.andThen(managedProject(thread)),
                Effect.mapError((cause) => new WorktreeRestoreError({ path: thread.cwd, cause })),
              )

              if (project === null) {
                return yield* interruptible(activate)
              }

              const restored = yield* reopen(project, thread, confirmed)

              if (!restored) {
                return yield* interruptible(activate)
              }

              if (!('saved' in restored)) {
                yield* interruptible(activate).pipe(Effect.onError(() => restored.rollback))

                return yield* recovery.logRecovery(thread.cwd)
              }

              const { saved, observation, rollback, restoreFiles } = restored

              const commit = archives
                .commitRestore(
                  saved,
                  catalog.storage.remember(observation),
                  interruptible(activate),
                )
                .pipe(
                  Effect.mapError((cause) =>
                    cause._tag === 'ActivationFailed'
                      ? cause.error
                      : new WorktreeRestoreError({ path: thread.cwd, cause }),
                  ),
                )

              yield* restoreFiles.pipe(
                Effect.mapError((cause) => new WorktreeRestoreError({ path: thread.cwd, cause })),
                Effect.andThen(commit),
                Effect.scoped,
                Effect.onError(() => rollback),
              )

              yield* releaseRetiredBranch(archives, saved)

              yield* management.logRestore(saved)
            }),
          ),
        )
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
          const project = yield* managedProject(thread).pipe(Effect.orElseSucceed(() => null))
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

      const forgetReclaimed = Effect.fnUntraced(function* (path: string) {
        const saved = yield* archives.reclaimed(path)

        yield* archives.forgetReclaim(path)

        if (Option.isSome(saved)) {
          yield* releaseRetiredBranch(archives, saved.value)
        }
      })

      const discard = ({ path, project, losses, revision }: PendingDiscard) =>
        Effect.gen(function* () {
          if ((yield* managedProject({ project, cwd: path })) === null) {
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

          return yield* removal
            .remove(project, path, real, inspection.losses.includes('UncommittedChanges'))
            .pipe(
              Effect.tap(() =>
                releaseAutomaticBranch(branches, project, path, inspection, 'discard'),
              ),
              Effect.as<WorktreeOutcome>({ _tag: 'Removed', path }),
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
                    forgetReclaimed(path),
                  ),
            ]).pipe(Effect.ignore),
          ),
        )

      const reclaimIdle = Effect.gen(function* () {
        const blocked = yield* exclusive(removal.interrupted())
        const pending = yield* deletions.pendingDiscards

        for (const entry of pending) {
          if (!blocked.has(entry.path)) {
            yield* exclusive(discard(entry))
          }
        }

        yield* management.scheduled
      }).pipe(Effect.ignore)

      return WorktreeReclaim.of({
        recovery,
        shared: reserve(1),
        exclusive,
        linked,
        reserved,
        reclaim,
        restore,
        reclaimIdle,
        storage: management.storage,
        configure: management.configure,
        clean: management.clean,
        scheduled: management.scheduled,
        planDiscard,
        discard,
      })
    }),
  )
