import type { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { CreateThread } from '@harness/contracts/workspace-rpc'
import type { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Effect, Option } from 'effect'

import type { PublishFetch } from './checkout-fetch.ts'
import { localBranches, provisionalBranch } from './git-checkout.ts'
import { fetchBase } from './remote-base.ts'
import { prepareRemoteBase } from './remote-project.ts'
import { ownsAllocation } from './worktree-allocation.ts'

export const agentBaseFetch = (catalog: ThreadCatalog['Service']) =>
  Effect.fnUntraced(
    function* (target: ThreadId, request: CreateThread, publish?: PublishFetch) {
      const { project, checkout, inputId } = request

      if (checkout._tag !== 'NewWorktree' || Option.isSome(yield* catalog.find(target))) {
        return Option.none<string>()
      }

      if (request.remoteProject) {
        const reserved = yield* catalog.starts.reserveAgent(target, request)

        if (reserved._tag === 'Conflict' || reserved._tag === 'NotFound') {
          return yield* new WorkspaceError({ reason: 'InvalidInput' })
        }

        const { head } = yield* prepareRemoteBase(catalog, target, request, publish)

        return Option.some(head)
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
