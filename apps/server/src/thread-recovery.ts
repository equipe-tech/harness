import { basename } from 'node:path'

import type { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { Checkout, CreateThread } from '@harness/contracts/workspace-rpc'
import type { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Effect } from 'effect'
import type { FileSystem, Scope } from 'effect'

import type { PlacedThread } from './checkout-registration.ts'
import { branchExists, git } from './git-checkout.ts'
import { catalogThread } from './project-folders.ts'
import { verifyRemotePlacement } from './remote-project.ts'
import type { ThreadExecution } from './thread-execution.ts'
import { placementError } from './thread-startup.ts'
import { unavailable } from './workspace-unavailable.ts'
import { unlockPlacedWorktree } from './worktree-allocation.ts'
import type { WorktreeReclaim } from './worktree-reclaim.ts'

const commonDirectory = (cwd: string) =>
  git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'])

const linkedCheckout = Effect.fnUntraced(
  function* (reclaim: WorktreeReclaim['Service'], project: string, cwd: string) {
    if (!(yield* reclaim.linked(project, cwd))) {
      return false
    }

    const prefix = yield* git(cwd, ['rev-parse', '--show-prefix'])

    return prefix === '' && (yield* commonDirectory(cwd)) === (yield* commonDirectory(project))
  },
  Effect.orElseSucceed(() => false),
)

const selectedBranch = (checkout: Checkout) => {
  if (checkout._tag === 'NewWorktree') {
    return checkout.name
  }

  return checkout._tag === 'Branch' || checkout._tag === 'BranchWorktree'
    ? checkout.branch
    : undefined
}

const verifyBranch = Effect.fnUntraced(function* (
  reclaim: WorktreeReclaim['Service'],
  thread: PlacedThread,
  checkout: Checkout,
) {
  const { cwd } = thread

  const branch = selectedBranch(checkout)

  if (branch === undefined) {
    return
  }

  const head = yield* git(cwd, ['symbolic-ref', '--quiet', 'HEAD']).pipe(
    Effect.orElseSucceed(() => null),
  )

  if (head === null && checkout._tag === 'NewWorktree') {
    const report = yield* reclaim.recovery.inspect(thread, 'DetachedRepair')

    if (report.failure === null && report.head !== null) {
      return
    }
  }

  if (head !== `refs/heads/${branch}` || !(yield* branchExists(cwd, branch))) {
    return yield* new WorkspaceError({ reason: 'InvalidSettings' })
  }
})

const usesWorktree = (checkout: Checkout, project: string, cwd: string) =>
  checkout._tag === 'Worktree' ||
  checkout._tag === 'NewWorktree' ||
  (checkout._tag === 'BranchWorktree' && cwd !== project)

const verifyCheckout = Effect.fnUntraced(function* (
  reclaim: WorktreeReclaim['Service'],
  { project, checkout }: CreateThread,
  saved: PlacedThread,
) {
  const { cwd } = saved

  if (usesWorktree(checkout, project, cwd)) {
    if (
      saved.project !== project ||
      (checkout._tag === 'Worktree' && checkout.path !== cwd) ||
      !(yield* linkedCheckout(reclaim, project, cwd))
    ) {
      return yield* new WorkspaceError({ reason: 'NotFound' })
    }
  } else if (cwd !== project || saved.project !== null) {
    return yield* new WorkspaceError({ reason: 'InvalidSettings' })
  }

  yield* verifyBranch(reclaim, saved, checkout)
})

export const releasePlacementLocks = Effect.fnUntraced(function* (
  { starts }: ThreadCatalog['Service'],
  reclaim: WorktreeReclaim['Service'],
) {
  for (const { id, cwd, project, allocation } of yield* starts.committedAllocations) {
    const release =
      project && basename(cwd) === allocation
        ? reclaim.exclusive(unlockPlacedWorktree(project, cwd, allocation))
        : Effect.void

    yield* release.pipe(
      Effect.andThen(starts.finishAllocation(id, allocation)),
      Effect.catch((error) =>
        Effect.logWarning('Could not release the placement lock of a thread.', { id, error }),
      ),
    )
  }
})

export const recoverThreadCheckout = Effect.fnUntraced(function* (
  id: ThreadId,
  request: CreateThread,
  catalog: ThreadCatalog['Service'],
  execution: ThreadExecution['Service'],
  reclaim: WorktreeReclaim['Service'],
  agent?: { readonly source: ThreadId; readonly allocation: string | null },
): Effect.fn.Return<void, WorkspaceError, Scope.Scope | FileSystem.FileSystem> {
  yield* reclaim.exclusive(
    Effect.gen(function* () {
      const thread = { ...(yield* catalogThread(catalog, id)), id }

      if (thread.archivedAt !== null) {
        return yield* new WorkspaceError({ reason: 'Archived' })
      }

      if (agent) {
        yield* catalog.starts.access(agent.source, id)
      } else {
        yield* catalog.starts.checkGroup(request, id).pipe(Effect.mapError(placementError))
      }

      if (
        !request.remoteProject &&
        thread.project &&
        (yield* reclaim.recovery.inspect(thread)).failure === 'WorktreeMissing'
      ) {
        yield* reclaim.recovery.ensure(thread)
      }

      yield* execution.checkout.use(thread.cwd)

      yield* verifyCheckout(reclaim, request, thread)

      const allocation = request.remoteProject
        ? yield* verifyRemotePlacement(catalog, id, request, thread.cwd, reclaim)
        : agent?.allocation

      if (allocation && request.checkout._tag === 'NewWorktree') {
        yield* unlockPlacedWorktree(request.project, thread.cwd, allocation).pipe(
          Effect.mapError(unavailable),
        )
      }
    }),
  )
})
