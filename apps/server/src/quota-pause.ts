import { pendingInput, runAccount } from '@harness/agent-loop/thread-projections'
import { projectPendingQuestion } from '@harness/agent-loop/thread-status'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Option } from 'effect'

const heldTags = new Set<ThreadEvent['_tag']>(['InputQueued', 'InputWithdrawn'])

export const heldPause = (events: ReadonlyArray<ThreadEvent>) => {
  const pause = events.findLast(({ _tag }) => !heldTags.has(_tag))

  if (
    pause?._tag !== 'RunPaused' ||
    pause.reason !== 'UsageLimitReached' ||
    projectPendingQuestion(events, pause.runId) !== undefined
  ) {
    return
  }

  const held = pendingInput(events)

  return held.every(
    ({ sequence, continuation, steerRunId }) =>
      !continuation && (sequence > pause.sequence || steerRunId === pause.runId),
  )
    ? { pause, held }
    : undefined
}

export const quotaPause = (events: ReadonlyArray<ThreadEvent>) => {
  const { pause } = heldPause(events) ?? {}
  const account = pause && Option.getOrUndefined(runAccount(events, pause.runId))

  return pause === undefined || account === undefined
    ? undefined
    : { account, runId: pause.runId, stopSequence: pause.sequence }
}
