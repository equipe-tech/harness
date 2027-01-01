import { dirname } from 'node:path'

import { CheckoutFailure } from '@harness/contracts/workspace-repair'
import type { CheckoutReport, RepairCheckout } from '@harness/contracts/workspace-repair'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Effect, FileSystem, Option, Schema } from 'effect'

import { fetchCheckoutBranch, fetchSource } from './checkout-fetch.ts'
import type { PlacedThread } from './checkout-registration.ts'
import {
  checkoutLocation,
  conflict,
  directoryIdentity,
  fileError,
  linkedHead,
  localGit,
  pathInfo,
  repository,
} from './checkout-repair-path.ts'
import {
  confirmDetached,
  confirmedCheckout,
  recoveredDetached,
  recoveryRefs,
} from './checkout-repair-refs.ts'
import { registrations } from './checkout-repair-registrations.ts'
import { readCheckout } from './git-checkout.ts'
import { jsonDigest } from './json-digest.ts'
import { unavailable } from './workspace-unavailable.ts'
import { placementRoot } from './worktree-root.ts'

type Catalog = ThreadCatalog['Service']

type Recovery = {
  readonly common: string
  readonly project: string
  readonly real: string
  readonly branch: string | null
  readonly refs: Effect.Success<ReturnType<typeof recoveryRefs>>
  readonly source: Effect.Success<ReturnType<typeof fetchSource>>
  readonly stale: string | null
}

const assessment = (
  thread: PlacedThread,
  failure: CheckoutFailure | null,
  fields: Partial<Pick<CheckoutReport, 'branch' | 'head' | 'remote' | 'alternate' | 'fetchFrom'>>,
  recovery: Recovery | null = null,
  evidence?: unknown,
) => {
  const report = {
    id: thread.id,
    path: thread.cwd,
    project: thread.project,
    failure,
    branch: null,
    head: null,
    remote: null,
    alternate: null,
    ...fields,
  }

  const revision = jsonDigest([report, thread.coordinator, recovery, evidence])

  return { report: { ...report, revision }, recovery }
}

const checkoutCoordinator = Effect.fnUntraced(function* (catalog: Catalog, thread: PlacedThread) {
  if (thread.coordinator === null) {
    return thread.id
  }

  const owner = Option.getOrUndefined(
    yield* catalog.find(thread.coordinator).pipe(Effect.mapError(unavailable)),
  )

  if (owner?.cwd !== thread.cwd || owner.project !== thread.project || owner.coordinator !== null) {
    return yield* conflict()
  }

  return thread.coordinator
})

export const records = Effect.fnUntraced(function* (catalog: Catalog, thread: PlacedThread) {
  const path = thread.cwd

  const ownership = Option.getOrUndefined(
    yield* catalog.branches.find(path).pipe(Effect.mapError(unavailable)),
  )

  const latest = Option.getOrUndefined(
    yield* catalog.storage.latest(path).pipe(Effect.mapError(unavailable)),
  )

  if (
    [ownership, latest].some(
      (entry) => entry && (entry.path !== path || entry.project !== thread.project),
    )
  ) {
    return yield* conflict()
  }

  return { ownership, latest }
})

type Records = Effect.Success<ReturnType<typeof records>>

const recoverySource = Effect.fnUntraced(function* (
  catalog: Catalog,
  thread: PlacedThread,
  { ownership, latest }: Records,
) {
  if (ownership) {
    const coordinator = yield* checkoutCoordinator(catalog, thread)

    if (
      ownership.owner !== coordinator &&
      !(yield* catalog.branches
        .sharesCheckout(coordinator, ownership)
        .pipe(Effect.mapError(unavailable)))
    ) {
      return yield* conflict()
    }
  }

  const reclaimed = Option.getOrUndefined(
    yield* catalog.archives.reclaimed(thread.cwd).pipe(Effect.mapError(unavailable)),
  )

  if (reclaimed && (reclaimed.path !== thread.cwd || reclaimed.project !== thread.project)) {
    return yield* conflict()
  }

  return latest ?? reclaimed ?? ownership
})

const missing = Effect.fnUntraced(function* (
  catalog: Catalog,
  fs: FileSystem.FileSystem,
  thread: PlacedThread,
  project: string,
  common: string,
  real: string,
  history: Records,
) {
  const saved = yield* recoverySource(catalog, thread, history)
  const { ownership } = history

  if (!saved) {
    return assessment(thread, 'BranchMissing', {})
  }

  const gitDirectory = yield* localGit(project, [
    'rev-parse',
    '--path-format=absolute',
    '--git-common-dir',
  ])

  if (gitDirectory !== common) {
    return yield* new WorkspaceError({ reason: 'RepositoryUnavailable' })
  }

  const { branch } = saved
  const { stale, alternate } = yield* registrations(fs, project, common, real, branch)
  const refs = yield* recoveryRefs(fs, common, saved, ownership)
  const fields = { branch, head: refs.head, remote: refs.remote?.ref ?? null, alternate }
  const evidence = { saved, ownership, identity: yield* directoryIdentity(fs, common) }

  if (alternate !== null) {
    return assessment(thread, 'WorktreeConflict', fields, null, evidence)
  }

  const source = refs.fetchable ? yield* fetchSource(project) : null
  const recovery = { project, common, real, branch, refs, stale, source }

  return assessment(
    thread,
    refs.tip ? 'WorktreeMissing' : 'BranchMissing',
    source ? { ...fields, fetchFrom: source.remote } : fields,
    recovery,
    evidence,
  )
})

const select = (recovery: Recovery, action: 'Restore' | 'Commit' | 'Remote') => {
  const { refs, branch } = recovery

  switch (action) {
    case 'Restore':
      return branch && refs.tip ? { branch, head: refs.tip } : null
    case 'Commit':
      return refs.head ? { branch: null, head: refs.head } : null
    case 'Remote':
      return refs.remote ? { branch: null, head: refs.remote.head } : null
  }
}

const prepareLocation = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  recovery: Recovery,
) {
  const { project, real, common, stale } = recovery
  const parent = dirname(real)

  yield* fs.makeDirectory(parent, { recursive: true }).pipe(Effect.mapError(fileError))

  if (
    (yield* repository(fs, project)) !== common ||
    (yield* fs.realPath(parent).pipe(Effect.mapError(fileError))) !== parent ||
    (yield* pathInfo(fs, real))
  ) {
    return yield* conflict()
  }

  if (stale) {
    yield* localGit(project, ['worktree', 'remove', '--', real], 'WorktreeConflict')

    if (yield* pathInfo(fs, real)) {
      return yield* conflict()
    }
  }
})

const recreate = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  state: ReturnType<typeof assessment>,
  action: 'Restore' | 'Commit' | 'Remote',
) {
  const { report, recovery } = state

  if (!recovery) {
    return yield* new WorkspaceError({ reason: report.failure ?? 'WorktreeConflict' })
  }

  const selected = select(recovery, action)

  if (!selected) {
    return yield* new WorkspaceError({ reason: 'BranchMissing' })
  }

  const { project, real, common } = recovery

  yield* prepareLocation(fs, recovery)

  const target =
    selected.branch === null
      ? ['--detach', '--', real, selected.head]
      : ['--', real, selected.branch]

  yield* localGit(project, ['worktree', 'add', '--no-guess-remote', ...target], 'WorktreeConflict')

  const actual = yield* linkedHead(fs, common, real)

  if (actual.branch !== selected.branch || actual.head !== selected.head) {
    return yield* conflict()
  }

  if (actual.branch === null) {
    yield* confirmDetached(fs, actual)
  }
}, Effect.uninterruptible)

export const makeCheckoutRepair = (
  catalog: Catalog,
  fs: FileSystem.FileSystem,
  root: (project: string) => string,
) => {
  const matchesProject = Effect.fnUntraced(function* (path: string) {
    const saved = yield* catalog.storage.directory(path).pipe(Effect.mapError(unavailable))

    return Option.isNone(saved) || saved.value === (yield* directoryIdentity(fs, path))
  })

  const inspectDirectory = Effect.fnUntraced(function* (thread: PlacedThread) {
    const info = yield* pathInfo(fs, thread.cwd)

    if (info?.type !== 'Directory') {
      return assessment(thread, 'WorkingDirectoryMissing', {})
    }

    return assessment(thread, (yield* matchesProject(thread.cwd)) ? null : 'WorktreeConflict', {})
  })

  const examine = Effect.fnUntraced(function* (thread: PlacedThread, mode?: 'DetachedRepair') {
    const { project, cwd } = thread

    if (!project || project === cwd) {
      return yield* inspectDirectory(thread)
    }

    const placement = yield* placementRoot(catalog, root, project, cwd)
    const { real, present } = yield* checkoutLocation(fs, placement, cwd)
    const common = yield* repository(fs, project)

    if (!(yield* matchesProject(project))) {
      return assessment(thread, 'RepositoryUnavailable', {})
    }

    const history = yield* records(catalog, thread)

    if (!present) {
      return yield* missing(catalog, fs, thread, project, common, real, history)
    }

    const current = yield* linkedHead(fs, common, real)
    const saved = history.latest ?? history.ownership

    if (mode === 'DetachedRepair' && !(yield* recoveredDetached(fs, current))) {
      return yield* conflict()
    }

    if (saved && !(yield* confirmedCheckout(fs, common, current, saved, history.ownership))) {
      const { alternate } = yield* registrations(fs, project, common, real, saved.branch)

      return assessment(thread, 'WorktreeConflict', { alternate })
    }

    return {
      ...assessment(thread, null, { branch: current.branch, head: current.head }),
      ownership: history.ownership,
    }
  })

  const participantSnapshot = Effect.fn('CheckoutRepair.participantSnapshot')(function* (
    thread: PlacedThread,
  ) {
    const state = yield* examine(thread)

    if (state.report.failure) {
      return yield* new WorkspaceError({ reason: state.report.failure })
    }

    const identity = yield* directoryIdentity(fs, thread.cwd)

    if ('ownership' in state) {
      const { branch, head } = state.report
      const allocation = state.ownership?.branch === branch ? state.ownership : undefined

      return { identity, branch, head, allocation }
    }

    const { git, branch } = yield* readCheckout(thread.cwd).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
    )

    const head = git
      ? yield* localGit(thread.cwd, ['rev-parse', '--revs-only', 'HEAD^{commit}'])
      : null

    return { identity, branch, head, allocation: undefined }
  })

  const ensure = Effect.fn('CheckoutRepair.ensure')(function* (thread: PlacedThread) {
    const state = yield* examine(thread)

    if (state.report.failure !== null) {
      yield* recreate(fs, state, 'Restore')
    }
  })

  const inspect = Effect.fn('CheckoutRepair.inspect')(function* (
    thread: PlacedThread,
    mode?: 'DetachedRepair',
  ) {
    return yield* examine(thread, mode).pipe(
      Effect.map(({ report }) => report),
      Effect.catch((error) =>
        Schema.is(CheckoutFailure)(error.reason)
          ? Effect.succeed(assessment(thread, error.reason, {}).report)
          : Effect.fail(error),
      ),
    )
  })

  const repair = Effect.fn('CheckoutRepair.repair')(function* (
    thread: PlacedThread,
    request: RepairCheckout,
  ) {
    if (request.id !== thread.id || request.action._tag === 'Reconnect') {
      return yield* new WorkspaceError({ reason: 'InvalidInput' })
    }

    const state = yield* examine(thread)

    if (state.report.revision !== request.revision) {
      return yield* new WorkspaceError({ reason: 'Busy' })
    }

    if (request.action._tag === 'Fetch') {
      const { recovery } = state

      if (!recovery?.source || !recovery.branch) {
        return yield* new WorkspaceError({ reason: 'InvalidInput' })
      }

      yield* fetchCheckoutBranch(recovery.project, recovery.branch, recovery.source)

      return
    }

    yield* recreate(fs, state, request.action._tag)
  })

  return { ensure, inspect, participantSnapshot, repair }
}
