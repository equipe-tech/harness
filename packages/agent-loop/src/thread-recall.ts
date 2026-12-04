import type { CellId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Result } from 'effect'
import type { Schema } from 'effect'

import { callKey } from './cell-collection.ts'
import { clipExcerpt, jsonText, outcomeOutput, outcomeStatus } from './event-text.ts'
import { runNote } from './thread-projections.ts'
import { ToolFailure } from './tool-registry.ts'

export const recallToolName = 'recall'

export type RecallRequest = {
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
  const cellOwners = new Map<CellId, string>()
  const results = new Set<string>()

  for (const event of events) {
    if (event._tag === 'CellStarted') {
      cellOwners.set(event.cellId, callKey(event.runId, event.toolCallId))
    }

    if (event._tag === 'ItemCompleted' && event.item._tag === 'ToolCall') {
      const { name, toolCallId } = event.item

      if (name === recallToolName) {
        results.add(callKey(event.runId, toolCallId))
      }
    }

    if (event._tag === 'ToolCallStarted' && event.nested?.name === recallToolName) {
      const { cellId } = event.nested

      const owner = cellOwners.get(cellId)

      results.add(callKey(event.runId, event.toolCallId, cellId))

      if (owner) {
        results.add(owner)
      }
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
  { outcome }: Extract<ThreadEvent, { _tag: 'ToolCallFinished' }>,
  call: ToolCall | undefined,
) =>
  [
    ...(call ? [`Arguments:\n${jsonText(call.arguments)}`] : []),
    `Outcome: ${outcomeStatus(outcome)}`,
    outcomeOutput(outcome),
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
}

const resultEvent = (
  event: Extract<ThreadEvent, { _tag: 'ToolCallFinished' }>,
  { calls, ownResults }: Sources,
): ReadonlyArray<RecallableEvent> => {
  const key = callKey(event.runId, event.toolCallId, event.nested?.cellId)
  const call = calls.get(key)

  return ownResults.has(key)
    ? []
    : [
        {
          sequence: event.sequence,
          label: `tool result of ${call?.name ?? 'tool'}`,
          text: resultText(event, call),
        },
      ]
}

const recallableEvent = (event: ThreadEvent, sources: Sources): ReadonlyArray<RecallableEvent> => {
  const { sequence } = event

  switch (event._tag) {
    case 'InputQueued':
      return sources.accepted.has(event.inputId)
        ? [{ sequence, label: 'user input', text: event.text }]
        : []
    case 'ItemCompleted':
      return itemEvent(event)
    case 'ToolCallFinished':
      return resultEvent(event, sources)
    case 'RunCancelled':
    case 'CellEnded': {
      const note = runNote(event)

      return note ? [{ sequence, label: 'run note', text: note.message.text }] : []
    }
    default:
      return []
  }
}

const recallableEvents = (events: ReadonlyArray<ThreadEvent>) => {
  const calls = new Map<string, ToolCall>()

  const sources = {
    calls,
    ownResults: recallResults(events),
    accepted: new Set(
      events.flatMap((event) => (event._tag === 'InputAccepted' ? [event.inputId] : [])),
    ),
  }

  return events.flatMap((event) => {
    if (event._tag === 'ItemCompleted' && event.item._tag === 'ToolCall') {
      calls.set(callKey(event.runId, event.item.toolCallId), event.item)
    }

    if (event._tag === 'ToolCallStarted' && event.nested) {
      calls.set(callKey(event.runId, event.toolCallId, event.nested.cellId), event.nested)
    }

    return recallableEvent(event, sources).filter(({ text }) => text.trim() !== '')
  })
}

const readEvent = (
  events: ReadonlyArray<RecallableEvent>,
  sequence: number,
  offset: number,
  limit: number,
) => {
  const event = events.find((candidate) => candidate.sequence === sequence)

  if (!event) {
    return failure(`Event ${sequence} has no text to recall.`)
  }

  const { length } = event.text

  if (offset >= length) {
    return failure(`Offset is outside this event (${length} characters).`)
  }

  const end = Math.min(length, offset + limit)

  return Result.succeed(
    [
      `[${sequence}] ${event.label}`,
      `Characters ${offset}-${end} of ${length}. ${end < length ? `Continue with offset ${end}.` : 'End of the event.'}`,
      '',
      event.text.slice(offset, end),
    ].join('\n'),
  )
}

const searchEvents = (events: ReadonlyArray<RecallableEvent>, query: string, page: number) => {
  const terms = [...new Set(query.toLocaleLowerCase().match(/[\p{L}\p{N}_./:-]+/gu))]

  if (terms.length === 0) {
    return failure('Use at least one searchable keyword.')
  }

  const hits = events
    .flatMap((event) => {
      const text = event.text.toLocaleLowerCase()

      const positions = terms.flatMap((term) => {
        const position = text.indexOf(term)

        return position >= 0 ? [position] : []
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
  const recallable = recallableEvents(events)

  if (sequence !== undefined) {
    return query === undefined
      ? readEvent(recallable, sequence, offset ?? 0, limit ?? defaultSlice)
      : failure('Use either sequence or query, not both.')
  }

  if (offset !== undefined || limit !== undefined) {
    return failure('offset and limit require sequence.')
  }

  return query === undefined
    ? failure('Use sequence or query.')
    : searchEvents(recallable, query, page)
}
