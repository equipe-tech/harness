import type { GitHubRemote } from '@harness/contracts/github-links'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { Checkout } from '@harness/contracts/workspace-rpc'
import type { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Effect, FileSystem, Option } from 'effect'

import { baseRemote, branchRemote, followsRepository } from './branch-remote.ts'
import {
  branchExists,
  branchHolder,
  checkoutRoot,
  fetchRemoteBranch,
  localBranches,
} from './git-checkout.ts'
import { adoptBranchWorktree, allocateBranchWorktree } from './worktree-allocation.ts'
import type { WorktreeReclaim } from './worktree-reclaim.ts'

type BranchCheckout = {
  readonly project: string
  readonly branch: string
  readonly catalog: ThreadCatalog['Service']
  readonly reclaim: WorktreeReclaim['Service']
}

export const branchLocation = ({ project, branch, catalog, reclaim }: BranchCheckout) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const holder = yield* branchHolder(project, branch)

    if (Option.isNone(holder)) {
      return { _tag: 'Free' } as const
    }

    if (holder.value === (yield* checkoutRoot(project))) {
      return { _tag: 'Checkout', path: project } as const
    }

    for (const path of yield* catalog.worktrees(project)) {
      const real = yield* fs.realPath(path).pipe(Effect.orElseSucceed(() => path))

      if (real === holder.value && (yield* reclaim.linked(project, path))) {
        return { _tag: 'Checkout', path } as const
      }
    }

    return { _tag: 'Foreign' } as const
  })

const rejected = (reason: WorkspaceError['reason']) => new WorkspaceError({ reason })

const nests = (left: string, right: string) =>
  left.startsWith(`${right}/`) || right.startsWith(`${left}/`)

const fetchBase = (project: string, base: string) =>
  Effect.gen(function* () {
    const remote = yield* baseRemote(project, base).pipe(
      Effect.mapError(() => rejected('Unavailable')),
    )

    const found =
      Option.isSome(remote) &&
      (yield* fetchRemoteBranch(project, remote.value, base).pipe(
        Effect.mapError(() => rejected('Unavailable')),
      ))

    return found ? remote : yield* rejected('RemoteMissing')
  })

export const fetchBranchAhead = (project: string, checkout: Checkout) =>
  Effect.gen(function* () {
    if (checkout._tag === 'NewWorktree' && checkout.fromRemote === true) {
      return yield* fetchBase(project, checkout.base)
    }

    if (checkout._tag !== 'BranchWorktree' || (yield* branchExists(project, checkout.branch))) {
      return Option.none<string>()
    }

    const remote = yield* branchRemote(project, checkout.repository).pipe(
      Effect.mapError(() => rejected('Unavailable')),
    )

    if (Option.isNone(remote)) {
      return yield* rejected('RemoteMissing')
    }

    const branches = yield* localBranches(project).pipe(
      Effect.mapError(() => rejected('InvalidSettings')),
    )

    if (branches.some((other) => nests(other, checkout.branch))) {
      return yield* rejected('BranchNameConflict')
    }

    const found = yield* fetchRemoteBranch(project, remote.value, checkout.branch).pipe(
      Effect.mapError(() => rejected('Unavailable')),
    )

    if (!found) {
      return yield* rejected('InvalidSettings')
    }

    return remote
  })

export const placeOnBranch = (
  options: BranchCheckout & {
    readonly root: string
    readonly repository: GitHubRemote | undefined
    readonly fetched: Option.Option<string>
    readonly inputId: string
  },
) =>
  Effect.gen(function* () {
    const { project, branch, repository, root, reclaim, fetched, inputId } = options
    const { reserved } = reclaim
    const local = yield* branchExists(project, branch)

    if (local && repository !== undefined) {
      const follows = yield* followsRepository(project, branch, repository).pipe(
        Effect.mapError(() => rejected('Unavailable')),
      )

      if (!follows) {
        return yield* rejected('BranchNameConflict')
      }
    }

    const location = yield* branchLocation(options).pipe(
      Effect.mapError((error) =>
        rejected(error._tag === 'GitFailure' ? 'InvalidSettings' : 'Unavailable'),
      ),
    )

    if (location._tag === 'Checkout') {
      return location.path
    }

    if (location._tag === 'Foreign') {
      const own = yield* adoptBranchWorktree({ project, branch, inputId, root, reserved }).pipe(
        Effect.mapError(() => rejected('Unavailable')),
      )

      return yield* Effect.fromOption(own).pipe(
        Effect.mapError(() => rejected('BranchNameConflict')),
      )
    }

    const remote = local ? undefined : Option.getOrUndefined(fetched)

    if (!local && remote === undefined) {
      return yield* rejected('Unavailable')
    }

    return yield* allocateBranchWorktree({
      project,
      branch,
      root,
      inputId,
      remote,
      reserved,
    }).pipe(Effect.mapError(() => rejected('Unavailable')))
  })
