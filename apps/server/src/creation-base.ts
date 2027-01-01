import type { ThreadId } from '@harness/contracts/ids'
import type { CreateThread } from '@harness/contracts/workspace-rpc'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Effect, Exit, Option } from 'effect'

import { baseExists, fetchBase } from './remote-base.ts'
import { prepareRemoteBase } from './remote-project.ts'
import type { AgentBase } from './thread-startup.ts'

export const missingBase = (agent: boolean) =>
  new WorkspaceError({ reason: agent ? 'BranchMissing' : 'InvalidSettings' })

export const creationBase = Effect.fnUntraced(function* (
  catalog: ThreadCatalog['Service'],
  request: CreateThread,
  id: ThreadId | undefined,
  agent: { readonly allocation: string; readonly base: AgentBase | undefined } | undefined,
  recovering: boolean,
) {
  if (request.remoteProject) {
    if (agent?.base) {
      yield* agent.base
    }

    const { head, allocation } = yield* prepareRemoteBase(catalog, id, request)

    return { allocation, baseCommit: Exit.succeed(Option.some(head)) }
  }

  const { project, checkout } = request

  const baseCommit = yield* Effect.gen(function* () {
    if (checkout._tag === 'NewWorktree' && !(yield* baseExists(project, checkout))) {
      return yield* missingBase(agent !== undefined)
    }

    return yield* agent?.base ?? fetchBase(project, checkout)
  }).pipe(Effect.exit)

  if (!agent || !recovering) {
    yield* baseCommit
  }

  return { allocation: agent?.allocation, baseCommit }
})
