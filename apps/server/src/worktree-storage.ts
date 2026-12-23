import type { CleanStorage, StorageEvent, StoragePolicy } from '@harness/contracts/workspace-repair'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { WorktreeOutcome } from '@harness/contracts/workspace-rpc'
import { Clock, Effect, Equal, FileSystem, Option } from 'effect'

import { releaseAutomaticBranch, reopenWorktree } from './automatic-branch.ts'
import { git, removeWorktree } from './git-checkout.ts'
import { unavailable } from './workspace-unavailable.ts'
import { backupBase, backupRef, restoreBackup, saveBackup } from './worktree-backup.ts'
import { inspectStorage, storageCheckout, storageUsers } from './worktree-storage-inspection.ts'
import type { StorageContext, StorageTarget } from './worktree-storage-inspection.ts'
import { storageReport } from './worktree-storage-report.ts'

type Plan = Effect.Success<ReturnType<typeof inspectStorage>>

type Exclusive = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>

type Saved = StorageTarget & {
  readonly head: string
  readonly branch: string | null
}

const changed = () => new WorkspaceError({ reason: 'DeletionChanged' })

const ensureCurrent = (matches: boolean) => (matches ? Effect.void : Effect.fail(changed()))

export const makeWorktreeStorage = (context: StorageContext, exclusive: Exclusive) => {
  const { fs, catalog } = context
  const { archives, branches, storage } = catalog

  const log = (path: string, action: StorageEvent['action'], detail = '') =>
    Clock.currentTimeMillis.pipe(
      Effect.flatMap((at) => storage.log({ path, action, at, detail })),
      Effect.catch(() => Effect.logWarning('Failed to record a worktree storage event.')),
    )

  const logFailure = (path: string, detail: string) =>
    storage.events.pipe(
      Effect.map((events) => events.find((event) => event.path === path)),
      Effect.orElseSucceed(() => undefined),
      Effect.flatMap((latest) =>
        latest?.action === 'Failed' && latest.detail === detail
          ? Effect.void
          : log(path, 'Failed', detail),
      ),
    )

  const restoreSnapshot = Effect.fnUntraced(function* (saved: Saved) {
    const { project, path, head: ref, branch } = saved
    const base = yield* backupBase(fs, project, path, ref)

    if (!(yield* fs.exists(path))) {
      if (branch !== null) {
        const tip = yield* git(project, ['rev-parse', '--verify', 'refs/heads/' + branch])

        yield* ensureCurrent(tip === base)
      }

      yield* reopenWorktree(branches, { project, path, head: base, branch }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
      )
    }

    const { real } = yield* storageUsers(context, saved)
    const read = storageCheckout(fs, saved, real, true)
    const checkout = yield* read

    yield* ensureCurrent(checkout.branch === branch && checkout.head === base)

    yield* restoreBackup(fs, ref, checkout, read)
  })

  const reopenSaved = (saved: Saved) =>
    Effect.gen(function* () {
      const { path, head } = saved
      const ref = backupRef(path, head)

      if (ref !== null) {
        yield* restoreSnapshot(saved)
      } else {
        yield* reopenWorktree(branches, saved).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
        )
      }
    }).pipe(
      Effect.tapError(() =>
        logFailure(
          saved.path,
          'Could not verify the restored checkout. The archive record was kept.',
        ),
      ),
      Effect.uninterruptible,
    )

  const finishRestore = ({ path, head }: Saved) =>
    archives
      .forgetReclaim(path)
      .pipe(Effect.andThen(log(path, 'Restored', backupRef(path, head) ?? '')))

  const recoverRemoval = Effect.fnUntraced(function* (
    target: StorageTarget,
    plan: Plan,
    backup: Effect.Success<ReturnType<typeof saveBackup>> | null,
  ) {
    if (!(yield* fs.exists(target.path))) {
      return
    }

    if (!backup) {
      return yield* archives.forgetReclaim(target.path)
    }

    const { real } = yield* storageUsers(context, target)
    const current = yield* storageCheckout(fs, target, real, true)

    yield* ensureCurrent(
      Equal.equals(current.identity, plan.identity) &&
        current.head === plan.head &&
        current.branch === plan.branch &&
        current.inspection.index === plan.inspection.index,
    )

    yield* backup.rollback
  })

  const execute = (target: StorageTarget, plan: Plan) =>
    Effect.gen(function* () {
      const { project, path } = target
      const { real, branch, inspection } = plan
      const backup = plan.changes.size ? yield* saveBackup(fs, path, plan) : null
      const saved = { project, path, branch, head: backup?.ref ?? plan.head }

      if (backup) {
        yield* log(path, 'Snapshot', backup.ref)
      }

      const recheck = storage.policy.pipe(
        Effect.flatMap((policy) => inspectStorage(context, target, policy)),
      )

      yield* archives.recordReclaim(saved)

      yield* recheck.pipe(
        Effect.flatMap((current) => ensureCurrent(current.revision === plan.revision)),
        Effect.andThen(backup?.verify ?? Effect.void),
        Effect.tapError(() => archives.forgetReclaim(path).pipe(Effect.ignore)),
      )

      yield* Effect.gen(function* () {
        if (backup) {
          yield* backup.revert.pipe(
            Effect.catchTag('UnverifiedBackup', () => Effect.fail(changed())),
          )

          const clean = yield* recheck

          yield* ensureCurrent(clean.changes.size === 0 && clean.basis === plan.basis)

          yield* backup.verify
        }

        yield* removeWorktree(project, real, false)
      }).pipe(
        Effect.tapError(() =>
          recoverRemoval(target, plan, backup).pipe(
            Effect.catch(() => Effect.logWarning('Worktree cleanup requires recovery.')),
          ),
        ),
      )

      yield* releaseAutomaticBranch(branches, project, path, inspection, 'archive')

      yield* log(path, 'Removed')
    }).pipe(
      Effect.scoped,
      Effect.tapError(() =>
        logFailure(
          target.path,
          'Cleanup stopped because the checkout could not be safely removed.',
        ),
      ),
      Effect.uninterruptible,
    )

  const reclaim = (target: StorageTarget) =>
    Effect.gen(function* () {
      const { path } = target
      const policy = yield* storage.policy

      if (policy.hours === 'Keep' || Option.isSome(yield* archives.reclaimed(path))) {
        return { _tag: 'None' } as const
      }

      const now = yield* Clock.currentTimeMillis
      const plan = yield* inspectStorage(context, target, policy, now)

      yield* execute(target, plan)

      return { _tag: 'Removed', path } as const
    }).pipe(
      Effect.catchTag('RetainedWorktree', () => Effect.succeed<WorktreeOutcome>({ _tag: 'None' })),
      Effect.catch((error) =>
        Effect.succeed<WorktreeOutcome>({
          _tag: 'Kept',
          path: target.path,
          reason: error._tag === 'UnsafeCheckout' ? error.reason : 'Unavailable',
        }),
      ),
      exclusive,
    )

  const scheduled = Effect.gen(function* () {
    const { hours } = yield* storage.policy

    if (hours === 'Keep') {
      return
    }

    const cutoff = (yield* Clock.currentTimeMillis) - hours * 3_600_000

    for (const row of yield* storage.entries) {
      if (row.archivedAt === null || (hours !== 0 && row.archivedAt > cutoff)) {
        continue
      }

      if (yield* fs.exists(row.path).pipe(Effect.orElseSucceed(() => false))) {
        yield* reclaim(row)
      }
    }
  }).pipe(Effect.catch(() => Effect.logWarning('Failed to read archived worktrees.')))

  const clean = ({ path, revision }: CleanStorage) =>
    Effect.gen(function* () {
      const rows = yield* storage.entries
      const matches = rows.filter((row) => row.path === path)
      const [target] = matches

      if (!target || matches.length !== 1 || target.archivedAt === null) {
        return yield* changed()
      }

      yield* ensureCurrent(Option.isNone(yield* archives.reclaimed(path)))

      const policy = yield* storage.policy
      const plan = yield* inspectStorage(context, target, policy).pipe(Effect.mapError(changed))

      yield* ensureCurrent(revision === plan.revision)

      yield* execute(target, plan)
    }).pipe(
      Effect.mapError((error) => (error instanceof WorkspaceError ? error : unavailable())),
      exclusive,
    )

  const configure = (policy: StoragePolicy) =>
    exclusive(storage.configure(policy).pipe(Effect.mapError(unavailable)))

  return {
    storage: storageReport(context),
    configure,
    scheduled,
    clean,
    reclaim,
    reopenSaved,
    finishRestore,
  }
}
