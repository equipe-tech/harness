import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Option } from 'effect'
import type { Schema } from 'effect'

import { reviewBoardName } from './board-review-call.ts'
import { callKey, waitedCell } from './cell-collection.ts'
import {
  agentInputLabel,
  cellImageNames,
  inputText,
  jsonText,
  outcomeOutput,
  outcomeStatus,
} from './event-text.ts'
import { definedCall } from './instruction-paths.ts'
import { noticeRecord } from './notice-text.ts'
import { recordText } from './quoted-record.ts'
import type { QuotedRecord } from './quoted-record.ts'
import { roomRecord } from './room-text.ts'
import { continuationNote, retainedSessions, runNote } from './run-notes.ts'
import type { RetainedSessions } from './run-notes.ts'
import { userRecord } from './user-input-recall.ts'

export const recallToolName = 'recall'

export type RecallableEvent = {
  readonly sequence: number
  readonly label: string
  readonly text: string
  readonly quoted?: QuotedRecord
}

type ToolCall = {
  readonly name: string
  readonly arguments: Schema.Json
  readonly sequence: number
}

export const recallResults = (events: ReadonlyArray<ThreadEvent>): ReadonlySet<string> => {
  const observed = new Map<string, string>()
  const recalled = new Set<string>()
  const results = new Set<string>()

  const observe = (event: Extract<ThreadEvent, { _tag: 'ToolCallFinished' }>) => {
    const key = callKey(event.runId, event.toolCallId)
    const cellId = observed.get(key)

    if (!event.nested && cellId !== undefined && recalled.has(cellId)) {
      results.add(key)
    }
  }

  for (const event of events) {
    if (event._tag === 'ItemCompleted' && event.item._tag === 'ToolCall') {
      const key = callKey(event.runId, event.item.toolCallId)

      if (event.item.name === recallToolName) {
        results.add(key)
      }

      Option.map(waitedCell(event.item), (cellId) => observed.set(key, cellId))
    } else if (event._tag === 'CellStarted') {
      observed.set(callKey(event.runId, event.toolCallId), event.cellId)
    } else if (event._tag === 'ToolCallStarted' && event.nested?.name === recallToolName) {
      recalled.add(event.nested.cellId)

      results.add(callKey(event.runId, event.toolCallId, event.nested.cellId))
    } else if (event._tag === 'ToolCallFinished') {
      observe(event)
    }
  }

  return results
}

const resultText = (
  { outcome, cellDelivery }: Extract<ThreadEvent, { _tag: 'ToolCallFinished' }>,
  call: ToolCall | undefined,
) =>
  [
    ...(call && call.name !== reviewBoardName ? [`Arguments:\n${jsonText(call.arguments)}`] : []),
    `Outcome: ${outcomeStatus(outcome)}`,
    outcomeOutput(outcome),
    ...cellImageNames(cellDelivery),
  ]
    .filter((part) => part !== '')
    .join('\n\n')

const itemEvent = ({
  sequence,
  item,
}: Extract<ThreadEvent, { _tag: 'ItemCompleted' }>): RecallableEvent | undefined => {
  if (item._tag === 'AssistantText') {
    return { sequence, label: 'assistant text', text: item.text }
  }

  return item._tag === 'Reasoning' ? { sequence, label: 'reasoning', text: item.text } : undefined
}

type Sources = {
  readonly calls: ReadonlyMap<string, ToolCall>
  readonly ownResults: ReadonlySet<string>
  readonly accepted: ReadonlySet<string>
  readonly sessions: RetainedSessions
}

const resultEvent = (
  event: Extract<ThreadEvent, { _tag: 'ToolCallFinished' }>,
  { calls, ownResults }: Sources,
): RecallableEvent | undefined => {
  const key = callKey(event.runId, event.toolCallId, event.nested?.cellId)
  const call = calls.get(key)

  const text = ownResults.has(key)
    ? cellImageNames(event.cellDelivery).join('\n')
    : resultText(event, call)

  return text
    ? { sequence: event.sequence, label: `tool result of ${call?.name ?? 'tool'}`, text }
    : undefined
}

const inputEvent = (event: Extract<ThreadEvent, { _tag: 'InputQueued' }>): RecallableEvent => {
  const { sequence } = event

  if (event.origin) {
    return { sequence, label: agentInputLabel(event.origin), text: event.text }
  }

  return event.continuation
    ? { sequence, label: 'run note', text: continuationNote(event) }
    : { sequence, label: 'user input', text: inputText(event) }
}

const quotedNote = (sequence: number, quoted: QuotedRecord): RecallableEvent => ({
  sequence,
  label: 'run note',
  text: recordText(quoted),
  quoted,
})

const recallableEvent = (event: ThreadEvent, sources: Sources): RecallableEvent | undefined => {
  const { sequence } = event

  switch (event._tag) {
    case 'InputQueued':
      return sources.accepted.has(event.inputId) ? inputEvent(event) : undefined
    case 'QuestionAnswered':
      return userRecord(event, sources.accepted)
    case 'ItemCompleted':
      return itemEvent(event)
    case 'ToolCallFinished':
      return resultEvent(event, sources)
    case 'InstructionsLoaded':
      return undefined
    case 'ThreadNoticeRead':
      return quotedNote(sequence, noticeRecord(event))
    case 'RoomPostsRead':
      return quotedNote(sequence, roomRecord(event))
    default: {
      const note = runNote(event, sources.sessions)

      return note ? { sequence, label: 'run note', text: note.message.text } : undefined
    }
  }
}

export const recallSources = (events: ReadonlyArray<ThreadEvent>): Sources => {
  const calls = new Map<string, ToolCall>()
  const accepted = new Set<string>()

  for (const event of events) {
    const defined = definedCall(event)

    if (defined) {
      calls.set(defined[0], { ...defined[1], sequence: event.sequence })
    } else if (event._tag === 'InputAccepted') {
      accepted.add(event.inputId)
    }
  }

  return { calls, ownResults: recallResults(events), accepted, sessions: retainedSessions(events) }
}

export const withText = (event: ThreadEvent, sources: Sources) => {
  const entry = recallableEvent(event, sources)

  return entry?.text.trim() ? entry : undefined
}

export function* rangeText(events: ReadonlyArray<ThreadEvent>, from: number, through: number) {
  const sources = recallSources(events)

  for (const stored of events) {
    if (stored.sequence >= from && stored.sequence <= through) {
      const event = withText(stored, sources)

      if (event) {
        yield event
      }
    }
  }
}
