import type { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { CreateThread } from '@harness/contracts/workspace-rpc'
import type { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Effect, Option } from 'effect'

import type { PublishFetch } from './checkout-fetch.ts'
import { localBranches, provisionalBranch } from './git-checkout.ts'
import { fetchBase } from './remote-base.ts'
import { ownsAllocation } from './worktree-allocation.ts'

export const agentBaseFetch = (catalog: ThreadCatalog['Service']) =>
  Effect.fnUntraced(
    function* (
      target: ThreadId,
      { project, checkout, inputId }: CreateThread,
      publish?: PublishFetch,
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

      return yield* fetchBase(project, checkout, publish)
    },
    Effect.mapError((error) =>
      error._tag === 'WorkspaceError' ? error : new WorkspaceError({ reason: 'Unavailable' }),
    ),
  )
