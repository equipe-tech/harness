import { isQueuedMessage } from '@harness/agent-loop/queued-messages'
import type { NoticeId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { TimelineEntry } from '@harness/contracts/workspace-rpc'

import type { QueuedInputs } from './queued-inputs.ts'
import { heldPause } from './quota-pause.ts'

type Tagged<Tag extends ThreadEvent['_tag']> = Extract<ThreadEvent, { _tag: Tag }>

const inputMessage = (
  { inputId, text, attachments, mentions, origin, queue }: Tagged<'InputQueued'>,
  { sequence, recordedAt }: Tagged<'InputQueued' | 'InputAccepted'>,
): Extract<TimelineEntry, { _tag: 'Message' }> => {
  const message = { _tag: 'Message', sequence, inputId, text, sentAt: recordedAt } as const

  return origin
    ? { ...message, role: 'Agent', origin }
    : {
        ...message,
        role: 'User',
        ...(attachments.length > 0 && { attachments }),
        ...(mentions.length > 0 && { mentions }),
        ...(queue && { queue }),
      }
}

export const acceptedInputEntry = (
  event: Tagged<'InputAccepted'>,
  input: Tagged<'InputQueued'>,
  joined: boolean,
): Exclude<TimelineEntry, { _tag: 'Work' }> => {
  const mark = joined ? { joined: true as const } : {}

  if (input.continuation) {
    return {
      _tag: 'RunContinued',
      sequence: event.sequence,
      ...(input.background && { background: true }),
      ...(event.recordedAt !== null && { at: event.recordedAt }),
      ...(input.model && { model: input.model }),
      ...mark,
    }
  }

  return { ...inputMessage(input, event), ...mark }
}

export const noticeEntry = (
  event: Tagged<'ThreadNoticeQueued' | 'ThreadNoticeRead'>,
): Extract<TimelineEntry, { _tag: 'ThreadNotice' }> => {
  const { sequence, notice, source, text } = event
  const entry = { _tag: 'ThreadNotice', sequence, notice, source, text } as const

  return event._tag === 'ThreadNoticeRead'
    ? { ...entry, sentAt: event.sentAt }
    : { ...entry, sentAt: event.recordedAt, queued: true }
}

export const queuedEntries = (
  history: ReadonlyArray<ThreadEvent>,
  { inputs }: QueuedInputs,
  notices: ReadonlyMap<NoticeId, Tagged<'ThreadNoticeQueued'>>,
): ReadonlyArray<TimelineEntry> => {
  const held = new Set(heldPause(history)?.held.map(({ inputId }) => inputId))

  const messages = Array.from(inputs.values()).flatMap(
    ({ event, sentDuringRun }): ReadonlyArray<TimelineEntry> =>
      event.origin ||
      isQueuedMessage(event) ||
      held.has(event.inputId) ||
      (sentDuringRun && !event.continuation)
        ? [{ ...inputMessage(event, event), queued: true }]
        : [],
  )

  return [...messages, ...Array.from(notices.values(), noticeEntry)].toSorted(
    (left, right) => left.sequence - right.sequence,
  )
}
