import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Option, Result } from 'effect'
import type { Schema } from 'effect'

import { callKey, waitedCell } from './cell-collection.ts'
import {
  cellImageNames,
  clipExcerpt,
  inputText,
  jsonText,
  outcomeOutput,
  outcomeStatus,
} from './event-text.ts'
import { continuationNote, retainedSessions, runNote } from './run-notes.ts'
import type { RetainedSessions } from './run-notes.ts'
import { ToolFailure } from './tool-registry.ts'

export const recallToolName = 'recall'

type RecallRequest = {
  readonly query?: string
  readonly sequence?: number
  readonly page?: number
  readonly offset?: number
  readonly limit?: number
}

type RecallableEvent = {
  readonly sequence: number
  readonly label: string
  readonly text: string
}

type ToolCall = { readonly name: string; readonly arguments: Schema.Json }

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

const pageSize = 5
const defaultSlice = 4000
const snippetLead = 160
const snippetWindow = 1000
const snippetLimit = 700

const failure = (message: string) => Result.fail(new ToolFailure({ message }))

const resultText = (
  { outcome, cellDelivery }: Extract<ThreadEvent, { _tag: 'ToolCallFinished' }>,
  call: ToolCall | undefined,
) =>
  [
    ...(call ? [`Arguments:\n${jsonText(call.arguments)}`] : []),
    `Outcome: ${outcomeStatus(outcome)}`,
    outcomeOutput(outcome),
    ...cellImageNames(cellDelivery),
  ]
    .filter((part) => part !== '')
    .join('\n\n')

const itemEvent = ({
  sequence,
  item,
}: Extract<ThreadEvent, { _tag: 'ItemCompleted' }>): ReadonlyArray<RecallableEvent> => {
  if (item._tag === 'AssistantText') {
    return [{ sequence, label: 'assistant text', text: item.text }]
  }

  return item._tag === 'Reasoning' ? [{ sequence, label: 'reasoning', text: item.text }] : []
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
): ReadonlyArray<RecallableEvent> => {
  const key = callKey(event.runId, event.toolCallId, event.nested?.cellId)
  const call = calls.get(key)

  const text = ownResults.has(key)
    ? cellImageNames(event.cellDelivery).join('\n')
    : resultText(event, call)

  return text
    ? [{ sequence: event.sequence, label: `tool result of ${call?.name ?? 'tool'}`, text }]
    : []
}

const recallableEvent = (event: ThreadEvent, sources: Sources): ReadonlyArray<RecallableEvent> => {
  const { sequence } = event

  switch (event._tag) {
    case 'InputQueued':
      if (!sources.accepted.has(event.inputId)) {
        return []
      }

      return event.continuation
        ? [{ sequence, label: 'run note', text: continuationNote(event) }]
        : [{ sequence, label: 'user input', text: inputText(event) }]
    case 'ItemCompleted':
      return itemEvent(event)
    case 'ToolCallFinished':
      return resultEvent(event, sources)
    case 'InstructionsLoaded':
      return []
    default: {
      const note = runNote(event, sources.sessions)

      return note ? [{ sequence, label: 'run note', text: note.message.text }] : []
    }
  }
}

const recallSources = (events: ReadonlyArray<ThreadEvent>): Sources => {
  const calls = new Map<string, ToolCall>()
  const accepted = new Set<string>()

  for (const event of events) {
    if (event._tag === 'ItemCompleted' && event.item._tag === 'ToolCall') {
      calls.set(callKey(event.runId, event.item.toolCallId), event.item)
    } else if (event._tag === 'ToolCallStarted' && event.nested) {
      calls.set(callKey(event.runId, event.toolCallId, event.nested.cellId), event.nested)
    } else if (event._tag === 'InputAccepted') {
      accepted.add(event.inputId)
    }
  }

  return { calls, ownResults: recallResults(events), accepted, sessions: retainedSessions(events) }
}

const withText = (event: ThreadEvent, sources: Sources) =>
  recallableEvent(event, sources).filter(({ text }) => text.trim() !== '')

const readEvent = (
  events: ReadonlyArray<ThreadEvent>,
  sequence: number,
  offset: number,
  limit: number,
) => {
  const stored = events.find((candidate) => candidate.sequence === sequence)
  const [event] = stored ? withText(stored, recallSources(events)) : []

  if (!event) {
    return failure(`Event ${sequence} has no text to recall.`)
  }

  const characters = Array.from(event.text)
  const { length } = characters

  if (offset >= length) {
    return failure(`Offset is outside this event (${length} characters).`)
  }

  const end = Math.min(length, offset + limit)

  return Result.succeed(
    [
      `[${sequence}] ${event.label}`,
      `Characters ${offset}-${end} of ${length}. ${end < length ? `Continue with offset ${end}.` : 'End of the event.'}`,
      '',
      characters.slice(offset, end).join(''),
    ].join('\n'),
  )
}

const searchEvents = (stored: ReadonlyArray<ThreadEvent>, query: string, page: number) => {
  const terms = [...new Set(query.toLocaleLowerCase().match(/[\p{L}\p{M}\p{N}_./:-]+/gu))]

  if (terms.length === 0) {
    return failure('Use at least one searchable keyword.')
  }

  const patterns = terms.map((term) => new RegExp(term.replaceAll('.', String.raw`\.`), 'iu'))
  const sources = recallSources(stored)
  const events = stored.flatMap((event) => withText(event, sources))

  const hits = events
    .flatMap((event) => {
      const positions = patterns.flatMap((pattern) => {
        const match = pattern.exec(event.text)

        return match ? [match.index] : []
      })

      const start = Math.max(0, Math.min(...positions) - snippetLead)

      return positions.length > 0
        ? [
            {
              event,
              score: positions.length,
              snippet: clipExcerpt(event.text.slice(start, start + snippetWindow), snippetLimit),
            },
          ]
        : []
    })
    .toSorted(
      (left, right) => right.score - left.score || right.event.sequence - left.event.sequence,
    )

  if (hits.length === 0) {
    return Result.succeed('No matching events in this thread.')
  }

  const pages = Math.ceil(hits.length / pageSize)

  if (page > pages) {
    return failure(`Page is outside the range 1-${pages}.`)
  }

  return Result.succeed(
    [
      `Page ${page}/${pages}. Matching events: ${hits.length}.`,
      'Snippets are parts of stored events. Pass a sequence to read the full text.',
      ...hits
        .slice((page - 1) * pageSize, page * pageSize)
        .map(({ event, snippet }) => `[${event.sequence}] ${event.label}\n${snippet}`),
    ].join('\n\n'),
  )
}

export const recallEvents = (
  events: ReadonlyArray<ThreadEvent>,
  { query, sequence, page = 1, offset, limit }: RecallRequest,
): Result.Result<string, ToolFailure> => {
  if (sequence !== undefined) {
    return query === undefined
      ? readEvent(events, sequence, offset ?? 0, limit ?? defaultSlice)
      : failure('Use either sequence or query, not both.')
  }

  if (offset !== undefined || limit !== undefined) {
    return failure('offset and limit require sequence.')
  }

  return query === undefined ? failure('Use sequence or query.') : searchEvents(events, query, page)
}
