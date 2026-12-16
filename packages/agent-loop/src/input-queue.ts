import type { InputId, RunId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'

import { projectThreadRun } from './thread-status.ts'

export type PendingInput = Extract<ThreadEvent, { _tag: 'InputQueued' }>

export const submittedInput = (events: ReadonlyArray<ThreadEvent>, inputId: InputId) =>
  events.find(
    (event): event is Extract<ThreadEvent, { _tag: 'InputQueued' | 'QuestionAnswered' }> =>
      (event._tag === 'InputQueued' || event._tag === 'QuestionAnswered') &&
      event.inputId === inputId,
  )

export const isQueuedInput = (events: ReadonlyArray<ThreadEvent>, inputId: InputId) =>
  events.findLast(
    (event) =>
      (event._tag === 'InputQueued' ||
        event._tag === 'InputAccepted' ||
        event._tag === 'InputWithdrawn') &&
      event.inputId === inputId,
  )?._tag === 'InputQueued'

const queuedInputs = (events: ReadonlyArray<ThreadEvent>) => {
  const queued = new Map<PendingInput['inputId'], PendingInput>()
  let accountChange = 0

  for (const event of events) {
    if (event._tag === 'ProviderAccountChanged') {
      accountChange = event.sequence
    }

    if (event._tag === 'InputQueued') {
      queued.set(event.inputId, event)
    }

    if (event._tag === 'InputAccepted' || event._tag === 'InputWithdrawn') {
      queued.delete(event.inputId)
    }
  }

  return { queued, accountChange }
}

export const pendingInput = (events: ReadonlyArray<ThreadEvent>): ReadonlyArray<PendingInput> => {
  const { queued, accountChange } = queuedInputs(events)
  const { runId } = projectThreadRun(events)

  const pending = Array.from(queued.values()).filter(
    (input) => input.steerRunId === undefined || input.steerRunId === runId,
  )

  return pending.some(({ sequence }) => sequence > accountChange) ? pending : []
}

export const withdrawRunInterrupts = (events: ReadonlyArray<ThreadEvent>, runId: RunId) =>
  Array.from(queuedInputs(events).queued.values()).flatMap((input) =>
    input.steerRunId === runId ? [{ _tag: 'InputWithdrawn', inputId: input.inputId } as const] : [],
  )
