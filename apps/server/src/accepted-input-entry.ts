import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { TimelineEntry } from '@harness/contracts/workspace-rpc'

type Tagged<Tag extends ThreadEvent['_tag']> = Extract<ThreadEvent, { _tag: Tag }>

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

  const { text, attachments, mentions } = input

  return {
    _tag: 'Message',
    sequence: event.sequence,
    role: 'User',
    inputId: event.inputId,
    text,
    ...(attachments.length > 0 && { attachments }),
    ...(mentions.length > 0 && { mentions }),
    ...mark,
    sentAt: event.recordedAt,
  }
}
