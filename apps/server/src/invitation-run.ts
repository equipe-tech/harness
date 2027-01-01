import { runInputs } from '@harness/agent-loop/run-authority'
import type { RunId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'

export const invitationRun = (events: ReadonlyArray<ThreadEvent>, runId: RunId) => {
  const [first] = runInputs(events, runId)

  if (first?._tag !== 'InputQueued' || !first.origin?.invitation) {
    return
  }

  const { inputId, origin } = first

  const takeover = events.find(
    (event) =>
      (event._tag === 'QuestionAnswered' ||
        (event._tag === 'InputAccepted' && event.inputId !== inputId)) &&
      event.runId === runId,
  )

  return { runId, inputId, origin, takeover: takeover?.sequence }
}
