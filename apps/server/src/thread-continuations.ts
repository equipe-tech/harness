import type { ThreadId } from '@harness/contracts/ids'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect } from 'effect'

import type { AgentWake } from './agent-delivery.ts'
import type { Attempt, ContinuationClaim } from './thread-attempt.ts'

export const makeContinuations = (
  schedule: (attempt: Attempt) => Effect.Effect<void>,
  attempts: ReadonlyMap<ThreadId, Attempt>,
) => {
  const wakes = new Map<ThreadId, 'Message' | undefined>()

  const continuation = (
    id: ThreadId,
    claim?: ContinuationClaim,
    agentWait?: AgentWake,
    awaits?: 'Message',
  ) => {
    const started = Deferred.makeUnsafe<void, WorkspaceError>()

    return Effect.as(
      schedule({ _tag: 'Continuation', id, started, claim, agentWait, awaits }),
      started,
    )
  }

  const resume = (id: ThreadId, awaits?: 'Message'): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (attempts.has(id)) {
        wakes.set(id, wakes.has(id) && !wakes.get(id) ? undefined : awaits)

        return Effect.void
      }

      return Effect.asVoid(continuation(id, undefined, undefined, awaits))
    })

  const wake = (id: ThreadId) => {
    const awaits = wakes.get(id)

    return wakes.delete(id) ? resume(id, awaits) : Effect.void
  }

  return { continuation, resume, wake }
}
