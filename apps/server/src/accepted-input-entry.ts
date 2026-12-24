import type { InputId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { TimelineEntry } from '@harness/contracts/workspace-rpc'

import { heldPause } from './quota-pause.ts'

type Tagged<Tag extends ThreadEvent['_tag']> = Extract<ThreadEvent, { _tag: Tag }>

const inputMessage = (
  { inputId, text, attachments, mentions, origin }: Tagged<'InputQueued'>,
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

export const queuedMessages = (
  history: ReadonlyArray<ThreadEvent>,
  queued: ReadonlyMap<InputId, Tagged<'InputQueued'>>,
): ReadonlyArray<TimelineEntry> => {
  const held = new Set(heldPause(history)?.held.map(({ inputId }) => inputId))

  return Array.from(queued.values()).flatMap((input) =>
    input.origin || held.has(input.inputId)
      ? [{ ...inputMessage(input, input), queued: true }]
      : [],
  )
}
