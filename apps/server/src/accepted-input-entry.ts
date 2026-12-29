import { activeRun } from '@harness/agent-loop/thread-projections'
import type { InputId, NoticeId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { TimelineEntry } from '@harness/contracts/workspace-rpc'
import { Option } from 'effect'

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

export const noticeEntry = (
  event: Tagged<'ThreadNoticeQueued' | 'ThreadNoticeRead'>,
): Extract<TimelineEntry, { _tag: 'ThreadNotice' }> => {
  const { sequence, notice, source, text } = event
  const entry = { _tag: 'ThreadNotice', sequence, notice, source, text } as const

  return event._tag === 'ThreadNoticeRead'
    ? { ...entry, sentAt: event.sentAt }
    : { ...entry, sentAt: event.recordedAt, queued: true }
}

const sentDuringRun = (history: ReadonlyArray<ThreadEvent>, { sequence }: Tagged<'InputQueued'>) =>
  Option.isSome(activeRun(history.filter((event) => event.sequence < sequence)))

export const queuedEntries = (
  history: ReadonlyArray<ThreadEvent>,
  queued: ReadonlyMap<InputId, Tagged<'InputQueued'>>,
  notices: ReadonlyMap<NoticeId, Tagged<'ThreadNoticeQueued'>>,
): ReadonlyArray<TimelineEntry> => {
  const held = new Set(heldPause(history)?.held.map(({ inputId }) => inputId))

  const messages = Array.from(queued.values()).flatMap((input): ReadonlyArray<TimelineEntry> =>
    input.origin ||
    held.has(input.inputId) ||
    (!input.continuation && sentDuringRun(history, input))
      ? [{ ...inputMessage(input, input), queued: true }]
      : [],
  )

  return [...messages, ...Array.from(notices.values(), noticeEntry)].toSorted(
    (left, right) => left.sequence - right.sequence,
  )
}
