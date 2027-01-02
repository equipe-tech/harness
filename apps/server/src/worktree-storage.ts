import type { ConfirmedTeam } from '@harness/contracts/coordination'
import type { ThreadId } from '@harness/contracts/ids'
import type { CleanStorage, StorageEvent, StoragePolicy } from '@harness/contracts/workspace-repair'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { WorktreeOutcome } from '@harness/contracts/workspace-rpc'
import { Clock, Effect, Equal, FileSystem, Option } from 'effect'

import {
  releaseAutomaticBranch,
  reopenWorktree,
  retryAutomaticRestore,
} from './automatic-branch.ts'
import type { BranchOwnership } from './automatic-branch.ts'
import { reservedBranches, sweepMergedBranches } from './branch-sweep.ts'
import type { Exclusive } from './branch-sweep.ts'
import { conflict, linkedHead, localGit, repository } from './checkout-repair-path.ts'
import { confirmDetached, confirmedCheckout, recoveredDetached } from './checkout-repair-refs.ts'
import { branchExists, branchHolder } from './git-checkout.ts'
import { isDisplaced, restoreRetiredBranch, retireBranch } from './retired-branch.ts'
import { unavailable } from './workspace-unavailable.ts'
import { backupBase, backupRef, restoreBackup, saveBackup } from './worktree-backup.ts'
import type { WorktreeRemoval } from './worktree-removal.ts'
import {
  archivedCheckout,
  checkRepository,
  inspectStorage,
  storageCheckout,
  storageUsers,
} from './worktree-storage-inspection.ts'
import type { StorageContext, StorageTarget } from './worktree-storage-inspection.ts'
import { storageReport } from './worktree-storage-report.ts'

type Plan = Effect.Success<ReturnType<typeof inspectStorage>>

type Saved = StorageTarget & {
  readonly head: string
  readonly branch: string | null
}

type Reclaim = Saved & { readonly restoreToken: string | null }

const ownsRevision = (ownership: BranchOwnership | undefined, revision: Saved) =>
  ownership?.branch === revision.branch &&
  ownership.project === revision.project &&
  ownership.head === revision.head

const changed = () => new WorkspaceError({ reason: 'DeletionChanged' })

const ensureCurrent = (matches: boolean) => (matches ? Effect.void : Effect.fail(changed()))

const heldElsewhere = (project: string, branch: string) =>
  Effect.map(branchHolder(project, branch), Option.isSome)

const freeBranch = (project: string, branch: string) =>
  Effect.gen(function* () {
    return (yield* branchExists(project, branch)) && !(yield* heldElsewhere(project, branch))
  })

export const makeWorktreeStorage = (
  context: StorageContext,
  exclusive: Exclusive,
  removal: WorktreeRemoval,
  archiveGraceMs: number,
) => {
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

  const verifyTip = Effect.fnUntraced(function* (project: string, branch: string, head: string) {
    const tip = yield* localGit(
      project,
      ['rev-parse', '--verify', 'refs/heads/' + branch],
      'WorktreeConflict',
    )

    if (tip !== head) {
      return yield* conflict()
    }
  })

  const recreate = (target: Saved) =>
    reopenWorktree(branches, target).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.andThen(archivedCheckout(fs, { project: target.project, cwd: target.path })),
    )

  const prepareRollback = (target: Saved, registration: string | null) => {
    if (registration === null) {
      return Effect.void
    }

    const { project, path, head, branch } = target

    return Effect.gen(function* () {
      if (
        registration === 'Unverified' ||
        (yield* archivedCheckout(fs, { project, cwd: path })) !== registration
      ) {
        return yield* conflict()
      }

      const { real } = yield* storageUsers(context, target)
      const current = yield* storageCheckout(fs, target, real, false, head)

      if (current.head !== head || current.branch !== branch) {
        return yield* conflict()
      }

      yield* removal.remove(project, path, real, false, registration)
    }).pipe(
      Effect.catch(() =>
        Effect.logWarning('Kept a checkout that could not be safely rolled back.', { path }),
      ),
    )
  }

  const restoreSnapshot = Effect.fnUntraced(function* (
    saved: Saved,
    thread: ThreadId,
    confirmed: ConfirmedTeam | undefined,
  ) {
    const { project, path, head: ref, branch } = saved
    const base = yield* backupBase(fs, project, path, ref)
    const observation = { project, path, head: base, branch }
    const present = yield* fs.exists(path)

    if (!present && branch !== null) {
      if (yield* heldElsewhere(project, branch)) {
        return yield* conflict()
      }

      yield* verifyTip(project, branch, base)
    }

    const registration = present ? null : yield* recreate(observation)
    const { real } = yield* storageUsers(context, saved)

    const read = storageCheckout(fs, saved, real, true, base).pipe(
      Effect.tap((checkout) =>
        checkout.branch === branch && checkout.head === base
          ? Effect.void
          : Effect.fail(conflict()),
      ),
    )

    const before = yield* read

    return {
      observation,
      rollback: prepareRollback(observation, registration),
      restoreFiles: archives.reserveRestore(thread, confirmed).pipe(
        Effect.andThen(restoreBackup(fs, ref, before, read)),
        Effect.tapError(() =>
          logFailure(path, 'Could not restore the snapshot. The archive record was kept.'),
        ),
      ),
    }
  })

  const createClean = Effect.fnUntraced(function* (saved: Saved) {
    const { project, path, head, branch } = saved

    if (yield* isDisplaced(branches, saved)) {
      return yield* recreate({ ...saved, branch: null })
    }

    yield* restoreRetiredBranch(branches, saved)

    const original = Option.getOrUndefined(yield* branches.find(path))

    if (branch !== null && !ownsRevision(original, saved) && (yield* freeBranch(project, branch))) {
      yield* verifyTip(project, branch, head)
    }

    return yield* recreate(saved)
  })

  const verifyDetached = Effect.fnUntraced(function* (
    current: Effect.Success<ReturnType<typeof linkedHead>>,
    present: boolean,
  ) {
    if (!present) {
      yield* confirmDetached(fs, current)
    }

    if (!(yield* recoveredDetached(fs, current))) {
      return yield* conflict()
    }
  })

  const prepareClean = Effect.fnUntraced(function* (saved: Reclaim, present: boolean) {
    const { restoreToken, project, path } = saved

    if (restoreToken === null) {
      return { branch: saved.branch, registration: present ? null : yield* createClean(saved) }
    }

    const branch = yield* retryAutomaticRestore(branches, saved, restoreToken, present)
    const registration = present ? null : yield* archivedCheckout(fs, { project, cwd: path })

    return { branch, registration }
  })

  const restoreClean = Effect.fnUntraced(function* (saved: Reclaim) {
    const { project, path, head } = saved
    const present = yield* fs.exists(path)
    const { branch, registration } = yield* prepareClean(saved, present)

    const { real } = yield* storageUsers(context, saved)

    yield* checkRepository(fs, project, real)

    const common = yield* repository(fs, project)
    const current = yield* linkedHead(fs, common, real)

    if (current.head !== head) {
      return yield* conflict()
    }

    const observation = { project, path, head, branch: current.branch }
    const rollback = prepareRollback(observation, registration)

    if (current.branch === null && branch !== null) {
      if (
        saved.restoreToken !== null ||
        ((yield* freeBranch(project, branch)) && !(yield* isDisplaced(branches, saved)))
      ) {
        return yield* conflict()
      }

      yield* verifyDetached(current, present)

      return { observation, rollback, restoreFiles: Effect.void }
    }

    const ownership = Option.getOrUndefined(yield* branches.find(path))

    if (current.branch !== branch && !ownsRevision(ownership, observation)) {
      return yield* conflict()
    }

    if (!(yield* confirmedCheckout(fs, common, current, observation, ownership))) {
      return yield* conflict()
    }

    return { observation, rollback, restoreFiles: Effect.void }
  })

  const reopenSaved = Effect.fnUntraced(
    function* (saved: Reclaim, thread: ThreadId, confirmed?: ConfirmedTeam) {
      return backupRef(saved.path, saved.head) !== null
        ? yield* restoreSnapshot(saved, thread, confirmed)
        : yield* restoreClean(saved)
    },
    (effect, saved) =>
      effect.pipe(
        Effect.tapError(() =>
          logFailure(
            saved.path,
            'Could not verify the restored checkout. The archive record was kept.',
          ),
        ),
        Effect.uninterruptible,
      ),
  )

  const logRestore = ({ path, head }: Saved) => log(path, 'Restored', backupRef(path, head) ?? '')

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

    const read = storageCheckout(fs, target, real, true).pipe(
      Effect.tap((current) =>
        ensureCurrent(
          Equal.equals(current.identity, plan.identity) &&
            current.head === plan.head &&
            current.branch === plan.branch &&
            current.inspection.index === plan.inspection.index,
        ),
      ),
    )

    yield* read

    yield* backup.rollback

    const restored = yield* read

    yield* ensureCurrent(
      [...plan.changes].every(([name, value]) => restored.changes.get(name) === value),
    )

    yield* archives.forgetReclaim(target.path)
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

        yield* removal.remove(project, path, real, false)
      }).pipe(
        Effect.tapError(() =>
          recoverRemoval(target, plan, backup).pipe(
            Effect.catch(() => Effect.logWarning('Worktree cleanup requires recovery.')),
          ),
        ),
      )

      yield* releaseAutomaticBranch(branches, project, path, inspection, 'archive')

      if (!backup && (yield* storage.policy).hours !== 'Keep') {
        yield* retireBranch(branches, saved, yield* reservedBranches(context, project))
      }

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

      return yield* exclusive(
        Effect.gen(function* () {
          const { users } = yield* storageUsers(context, target)
          const cutoff = (yield* Clock.currentTimeMillis) - archiveGraceMs

          if (
            archiveGraceMs > 0 &&
            users.some(({ archivedAt }) => archivedAt === null || archivedAt > cutoff)
          ) {
            return { _tag: 'None' } as const
          }

          yield* execute(target, plan)

          return { _tag: 'Removed', path } as const
        }),
      )
    }).pipe(
      Effect.catchTag('RetainedWorktree', () => Effect.succeed<WorktreeOutcome>({ _tag: 'None' })),
      Effect.catch((error) =>
        Effect.succeed<WorktreeOutcome>({
          _tag: 'Kept',
          path: target.path,
          reason: error._tag === 'UnsafeCheckout' ? error.reason : 'Unavailable',
        }),
      ),
      removal.inTurn,
    )

  const scheduled = Effect.gen(function* () {
    const { hours } = yield* storage.policy

    if (hours === 'Keep') {
      return
    }

    const ageLimit = Math.max(archiveGraceMs, hours * 3_600_000)
    const cutoff = (yield* Clock.currentTimeMillis) - ageLimit

    for (const row of yield* storage.entries) {
      if (row.archivedAt === null || (ageLimit > 0 && row.archivedAt > cutoff)) {
        continue
      }

      if (yield* fs.exists(row.path).pipe(Effect.orElseSucceed(() => false))) {
        yield* reclaim(row)
      }
    }

    yield* sweepMergedBranches(context, exclusive)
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
    prepareRollback,
    reopenSaved,
    logRestore,
  }
}
