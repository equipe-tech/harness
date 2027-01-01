import type { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { CreateThread } from '@harness/contracts/workspace-rpc'
import type { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Effect, FileSystem, Option } from 'effect'

import type { PublishFetch } from './checkout-fetch.ts'
import { localBranches, provisionalBranch } from './git-checkout.ts'
import { isRemoteWorktree } from './peer-repository.ts'
import { fetchBase } from './remote-base.ts'
import type { AgentStart } from './thread-startup.ts'
import { ownsAllocation, releaseInterrupted } from './worktree-allocation.ts'
import type { WorktreeReclaim } from './worktree-reclaim.ts'

export const needsBase = (
  agent: AgentStart | undefined,
  recovering: boolean,
  request: CreateThread,
) => !agent || !recovering || (agent.admission !== undefined && isRemoteWorktree(request.checkout))

export const releaseAgentAllocation = (
  catalog: ThreadCatalog['Service'],
  reclaim: WorktreeReclaim['Service'],
  worktrees: (project: string) => string,
  fs: FileSystem.FileSystem,
) =>
  Effect.fnUntraced(
    function* (target: ThreadId, request: CreateThread) {
      const { project, checkout, inputId } = request
      const pending = yield* catalog.starts.openAllocation(target, inputId, request)

      if (
        checkout._tag !== 'NewWorktree' ||
        Option.isNone(pending) ||
        Option.isSome(yield* catalog.find(target))
      ) {
        return
      }

      yield* releaseInterrupted(
        {
          ...checkout,
          project,
          root: worktrees(project),
          automaticName: provisionalBranch(inputId),
          branches: yield* localBranches(project),
          reserved: reclaim.reserved,
        },
        target,
        pending.value,
      )
    },
    (work) => reclaim.exclusive(work),
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.catch(() => Effect.logWarning('Could not verify an interrupted peer checkout.')),
  )

export const agentBaseFetch = (catalog: ThreadCatalog['Service']) =>
  Effect.fnUntraced(
    function* (
      target: ThreadId,
      { project, checkout, inputId }: CreateThread,
      publish?: PublishFetch,
      repository?: string,
    ) {
      if (checkout._tag !== 'NewWorktree' || Option.isSome(yield* catalog.find(target))) {
        return Option.none<string>()
      }

      const allocation = yield* catalog.starts.openAllocation(target, inputId)

      if (Option.isSome(allocation)) {
        const branches = yield* localBranches(project)
        const choice = { ...checkout, project, automaticName: provisionalBranch(inputId), branches }

        if (yield* ownsAllocation(choice, allocation.value)) {
          return Option.none<string>()
        }
      }

      return yield* fetchBase(project, checkout, publish, repository)
    },
    Effect.mapError((error) =>
      error._tag === 'WorkspaceError' ? error : new WorkspaceError({ reason: 'Unavailable' }),
    ),
  )
