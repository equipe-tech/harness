import { basename, dirname, join, resolve } from 'node:path'

import type { ThreadId } from '@harness/contracts/ids'
import type {
  CheckoutReport,
  RepairCheckout,
  StorageEvent,
} from '@harness/contracts/workspace-repair'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { SavedThread, ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Clock, Effect, Option, RcMap, Semaphore } from 'effect'
import type { FileSystem } from 'effect'

import {
  checkDestination,
  conflict,
  directoryIdentity,
  fileError,
  linkedHead,
  localGit,
  metadata,
  pathInfo,
  repository,
} from './checkout-repair-path.ts'
import { makeCheckoutRepair } from './checkout-repair.ts'
import { unavailable } from './workspace-unavailable.ts'

type Thread = SavedThread & { readonly id: ThreadId }

type Catalog = ThreadCatalog['Service']

const verifyMovedDirectory = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  thread: Thread,
  common: string,
  path: string,
) {
  const pointer = yield* metadata(fs, join(path, '.git'))
  const admin = resolve(path, pointer.slice(8))

  if (
    !pointer.startsWith('gitdir: ') ||
    dirname(admin) !== join(common, 'worktrees') ||
    (yield* fs.realPath(admin).pipe(Effect.mapError(fileError))) !== admin
  ) {
    return yield* conflict()
  }

  const previous = resolve(admin, yield* metadata(fs, join(admin, 'gitdir')))

  if (previous === join(path, '.git')) {
    return
  }

  const original = join(
    yield* fs.realPath(dirname(thread.cwd)).pipe(Effect.mapError(fileError)),
    basename(thread.cwd),
  )

  if (
    previous !== join(original, '.git') ||
    (yield* pathInfo(fs, original)) ||
    (yield* pathInfo(fs, join(admin, 'locked'))) ||
    resolve(admin, yield* metadata(fs, join(admin, 'commondir'))) !== common
  ) {
    return yield* conflict()
  }

  yield* localGit(
    thread.project ?? thread.cwd,
    ['worktree', 'repair', '--', path],
    'WorktreeConflict',
  )
})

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

  if (!expected || expected.project !== project) {
    return yield* conflict()
  }

  if (alternate === path) {
    yield* verifyMovedDirectory(fs, thread, common, path)
  }

  const checkout = yield* linkedHead(fs, common, path)

  if (checkout.branch !== expected.branch && checkout.head !== expected.head) {
    return yield* conflict()
  }

  if (checkout.head !== expected.head) {
    yield* localGit(
      path,
      ['merge-base', '--is-ancestor', expected.head, checkout.head],
      'WorktreeConflict',
    )
  }

  return checkout
})

const projectDestination = Effect.fnUntraced(function* (
  catalog: Catalog,
  fs: FileSystem.FileSystem,
  thread: Thread,
  path: string,
) {
  const { project, cwd } = thread
  const saved = yield* catalog.storage.directory(project ?? cwd).pipe(Effect.mapError(unavailable))

  if (!Option.contains(saved, yield* directoryIdentity(fs, path))) {
    return yield* conflict()
  }

  if (!project) {
    return { nextPath: path, nextProject: null }
  }

  yield* repository(fs, path)

  yield* localGit(path, ['worktree', 'repair'], 'WorktreeConflict')

  return { nextPath: cwd, nextProject: path }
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

  const destination =
    project && before.failure !== 'RepositoryUnavailable'
      ? yield* checkTarget(catalog, fs, thread, project, path, before.alternate).pipe(
          Effect.as({ nextProject: project, nextPath: path }),
        )
      : yield* projectDestination(catalog, fs, thread, path)

  yield* catalog.storage
    .reconnect({ id, path: cwd, project, ...destination })
    .pipe(Effect.mapError(conflict))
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

  const prepare = Effect.fnUntraced(function* (thread: Thread) {
    if (thread.archivedAt !== null) {
      return yield* new WorkspaceError({ reason: 'Archived' })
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
      ? locked(thread, Effect.flatMap(engine.inspect(thread), remember)).pipe(Effect.ignore)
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
