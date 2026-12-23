import { join } from 'node:path'

import type { ThreadId } from '@harness/contracts/ids'
import type {
  CheckoutReport,
  RepairCheckout,
  StorageEvent,
} from '@harness/contracts/workspace-repair'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { SavedThread, ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Clock, Effect, FileSystem, Option, RcMap, Semaphore } from 'effect'

import {
  projectRegistration,
  rememberWorktree,
  worktreeRegistration,
} from './checkout-registration.ts'
import {
  checkDestination,
  conflict,
  directoryIdentity,
  isOid,
  linkedHead,
  localGit,
  metadata,
  repository,
} from './checkout-repair-path.ts'
import { confirmedCheckout } from './checkout-repair-refs.ts'
import { makeCheckoutRepair } from './checkout-repair.ts'
import { presentWorktree } from './task-allocation.ts'
import { unavailable } from './workspace-unavailable.ts'

type Thread = SavedThread & { readonly id: ThreadId }

type Catalog = ThreadCatalog['Service']

const checkTarget = Effect.fnUntraced(function* (
  catalog: Catalog,
  fs: FileSystem.FileSystem,
  thread: Thread,
  project: string,
  path: string,
  alternate: string | null,
) {
  const { cwd } = thread
  const common = yield* repository(fs, project)

  const original = Option.getOrUndefined(
    yield* catalog.branches.find(cwd).pipe(Effect.mapError(unavailable)),
  )

  const observed = Option.getOrUndefined(
    yield* catalog.storage.latest(cwd).pipe(Effect.mapError(unavailable)),
  )

  const expected = observed ?? original

  if (
    !expected ||
    expected.project !== project ||
    alternate !== path ||
    !expected.branch ||
    !isOid(expected.head)
  ) {
    return yield* conflict()
  }

  const { admin, identity, change } = yield* worktreeRegistration(fs, thread, common, path)

  if ((yield* metadata(fs, join(admin, 'HEAD'))) !== 'ref: refs/heads/' + expected.branch) {
    return yield* conflict()
  }

  const head = yield* localGit(
    project,
    [`--git-dir=${admin}`, 'rev-parse', '--verify', 'HEAD^{commit}'],
    'WorktreeConflict',
  )

  const checkout = { admin, path, head, branch: expected.branch }

  if (!(yield* confirmedCheckout(fs, common, checkout, expected, original))) {
    return yield* conflict()
  }

  if (head !== expected.head) {
    yield* localGit(
      project,
      ['merge-base', '--is-ancestor', expected.head, head],
      'WorktreeConflict',
    )
  }

  const verify = Effect.gen(function* () {
    const current = yield* linkedHead(fs, common, path)

    if (current.admin !== admin || current.branch !== expected.branch || current.head !== head) {
      return yield* conflict()
    }
  })

  return { nextProject: project, nextPath: path, identity, change, verify }
})

const projectDestination = Effect.fnUntraced(function* (
  catalog: Catalog,
  fs: FileSystem.FileSystem,
  thread: Thread,
  path: string,
) {
  const { project, cwd } = thread
  const saved = yield* catalog.storage.directory(project ?? cwd).pipe(Effect.mapError(unavailable))

  const identity = yield* directoryIdentity(fs, path)

  if (!Option.contains(saved, identity)) {
    return yield* conflict()
  }

  if (!project) {
    return { nextPath: path, nextProject: null, identity, change: undefined, verify: Effect.void }
  }

  const change = yield* projectRegistration(fs, project, cwd, path)

  return { nextPath: cwd, nextProject: path, identity, change, verify: Effect.void }
})

const reconnect = Effect.fnUntraced(function* (
  catalog: Catalog,
  fs: FileSystem.FileSystem,
  thread: Thread,
  before: CheckoutReport,
  path: string,
) {
  const { project, cwd, id } = thread

  if (!before.failure || path === cwd || path === project) {
    return yield* conflict()
  }

  yield* checkDestination(fs, path)

  const { nextProject, nextPath, identity, change, verify } =
    project && before.failure !== 'RepositoryUnavailable'
      ? yield* checkTarget(catalog, fs, thread, project, path, before.alternate)
      : yield* projectDestination(catalog, fs, thread, path)

  let changed = false

  const register = Effect.gen(function* () {
    yield* checkDestination(fs, path)

    if ((yield* directoryIdentity(fs, path)) !== identity) {
      return yield* conflict()
    }

    if (change) {
      yield* change.apply

      changed = true
    }

    yield* verify
  })

  const rollback = Effect.gen(function* () {
    if (!change || !changed) {
      return
    }

    const saved = yield* catalog.find(id)

    if (Option.isSome(saved) && saved.value.cwd === cwd && saved.value.project === project) {
      yield* change.undo
    }
  })

  yield* catalog.storage
    .reconnect({ id, path: cwd, project, nextProject, nextPath }, register)
    .pipe(
      Effect.onError(() =>
        rollback.pipe(
          Effect.catch(() => Effect.logWarning('Could not restore checkout registration.')),
        ),
      ),
      Effect.mapError(({ cause }) => (cause instanceof WorkspaceError ? cause : conflict())),
      Effect.uninterruptible,
    )
})

export const makeCheckoutRecovery = Effect.fnUntraced(function* (
  catalog: Catalog,
  fs: FileSystem.FileSystem,
  root: (project: string) => string,
) {
  const engine = makeCheckoutRepair(catalog, fs, root)
  const paths = yield* RcMap.make({ lookup: (_path: string) => Semaphore.make(1) })
  const { storage } = catalog

  const log = (path: string, action: StorageEvent['action'], detail: string) =>
    Clock.currentTimeMillis.pipe(
      Effect.flatMap((at) => storage.log({ at, path, action, detail })),
      Effect.catch(() => Effect.logWarning('Could not record checkout recovery.')),
    )

  const remember = Effect.fnUntraced(function* (report: CheckoutReport) {
    const { path, project, head, branch } = report

    if (report.failure) {
      return yield* new WorkspaceError({ reason: report.failure })
    }

    if (project && head) {
      const previous = Option.getOrUndefined(
        yield* storage.latest(path).pipe(Effect.mapError(unavailable)),
      )

      if (previous?.head !== head || previous.branch !== branch) {
        yield* storage.remember({ path, project, head, branch }).pipe(Effect.mapError(unavailable))
      }
    }
  })

  const taskWorktree = (thread: Thread) =>
    thread.coordinator === null
      ? Effect.succeed(undefined)
      : catalog.taskWorktrees.find(thread.id).pipe(Effect.mapError(unavailable))

  const prepare = Effect.fnUntraced(function* (thread: Thread) {
    if (thread.archivedAt !== null) {
      return yield* new WorkspaceError({ reason: 'Archived' })
    }

    const task = yield* taskWorktree(thread)

    if (task) {
      if (task.coordinator !== thread.coordinator || join(task.path, task.prefix) !== thread.cwd) {
        return yield* conflict()
      }

      return yield* presentWorktree(task).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.filterOrFail(Boolean),
        Effect.mapError(conflict),
        Effect.asVoid,
      )
    }

    const report = yield* engine.inspect(thread)

    if (report.failure === 'WorktreeMissing') {
      yield* engine.repair(thread, {
        id: thread.id,
        revision: report.revision,
        action: { _tag: 'Restore' },
      })

      yield* remember(yield* engine.inspect(thread))

      yield* log(thread.cwd, 'Restored', 'Recovered local branch')
    } else {
      yield* remember(report)
    }

    if (thread.project) {
      yield* rememberWorktree(fs, thread, thread.project).pipe(Effect.ignore)
    }

    const directory = thread.project ?? thread.cwd

    if (Option.isNone(yield* storage.directory(directory).pipe(Effect.mapError(unavailable)))) {
      const identity = yield* directoryIdentity(fs, directory)

      yield* storage.bindDirectory(directory, identity).pipe(Effect.mapError(unavailable))
    }
  })

  const locked = <A>(thread: Thread, work: Effect.Effect<A, WorkspaceError>) =>
    RcMap.get(paths, thread.cwd).pipe(
      Effect.flatMap((gate) => gate.withPermit(work)),
      Effect.scoped,
    )

  const audit =
    (path: string) =>
    <A>(work: Effect.Effect<A, WorkspaceError>) =>
      Effect.tapError(work, (error) => log(path, 'Failed', error.reason))

  const repair = (thread: Thread, request: RepairCheckout) =>
    locked(
      thread,
      Effect.gen(function* () {
        if (request.action._tag === 'Reconnect') {
          const report = yield* engine.inspect(thread)

          if (report.revision !== request.revision) {
            return yield* new WorkspaceError({ reason: 'Busy' })
          }

          yield* reconnect(catalog, fs, thread, report, request.action.path)

          yield* log(thread.cwd, 'Reconnected', request.action.path)
        } else {
          yield* engine.repair(thread, request)

          if (request.action._tag === 'Fetch') {
            return yield* log(thread.cwd, 'Fetched', 'Remote branch')
          }

          yield* remember(yield* engine.inspect(thread))

          yield* log(thread.cwd, 'Restored', request.action._tag)
        }
      }).pipe(audit(thread.cwd)),
    )

  const observe = (thread: Thread) =>
    thread.project
      ? locked(
          thread,
          Effect.flatMap(taskWorktree(thread), (task) =>
            task ? Effect.void : Effect.flatMap(engine.inspect(thread), remember),
          ),
        ).pipe(Effect.ignore)
      : Effect.void

  return {
    inspect: engine.inspect,
    ensure: (thread: Thread) => locked(thread, prepare(thread).pipe(audit(thread.cwd))),
    restoreMissing: (thread: Thread) =>
      locked(
        thread,
        engine
          .ensure(thread)
          .pipe(
            Effect.andThen(log(thread.cwd, 'Restored', 'Recovered archived branch')),
            audit(thread.cwd),
          ),
      ),
    observe,
    repair,
  }
})
