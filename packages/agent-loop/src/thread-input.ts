import { InputId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import type { Delivery } from '@harness/contracts/thread-event'
import { Data, Effect } from 'effect'

import { submittedInput } from './thread-projections.ts'
import { projectPendingQuestion } from './thread-status.ts'
import type { ThreadStore } from './thread-store.ts'

export class InputIdConflict extends Data.TaggedError('InputIdConflict')<{
  readonly inputId: InputId
}> {}

export const commitThreadInput = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  text: string,
  delivery: Delivery,
  requestedId?: InputId,
) {
  const inputId = requestedId ?? InputId.make(crypto.randomUUID())
  const events = yield* store.read(threadId)
  const prior = submittedInput(events, inputId)

  if (prior) {
    if (prior.text !== text) {
      return yield* new InputIdConflict({ inputId })
    }

    return { inputId, interrupt: false }
  }

  const question = projectPendingQuestion(events)

  if (question) {
    const { runId, toolCallId } = question

    yield* store.appendBatch(threadId, [
      { _tag: 'QuestionAnswered', runId, toolCallId, inputId, text },
      {
        _tag: 'ToolCallFinished',
        runId,
        toolCallId,
        outcome: { _tag: 'Completed', content: text },
      },
    ])

    return { inputId, interrupt: false }
  }

  yield* store.append(threadId, { _tag: 'InputQueued', inputId, text, delivery })

  return { inputId, interrupt: delivery === 'Interrupt' }
})
