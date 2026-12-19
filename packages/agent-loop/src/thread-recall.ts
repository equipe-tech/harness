import { answerLine } from '@harness/contracts/question'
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
import { isWorkerInputId } from './worker-input-id.ts'

export const recallToolName = 'recall'

type RecallRequest = {
  readonly query?: string
  readonly userQuery?: string
  readonly sequence?: number
  readonly through?: number
  readonly page?: number
  readonly offset?: number
  readonly limit?: number
}

type RecallRange = {
  readonly sequence: number
  readonly through: number
  readonly offset: number
  readonly limit: number
  readonly userQuery: string | undefined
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
const rangeEvents = 32
const defaultSlice = 4000
const snippetLead = 160
const snippetWindow = 1000
const snippetLimit = 700

const failure = (message: string) => Result.fail(new ToolFailure({ message }))

const searchPatterns = (query: string) => {
  const terms = new Set(query.toLocaleLowerCase().match(/[\p{L}\p{M}\p{N}_./:-]+/gu))

  return Array.from(terms, (term) => new RegExp(term.replaceAll('.', String.raw`\.`), 'iu'))
}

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

const recallableEvent = (event: ThreadEvent, sources: Sources): RecallableEvent | undefined => {
  const { sequence } = event

  switch (event._tag) {
    case 'InputQueued':
      if (!sources.accepted.has(event.inputId)) {
        return undefined
      }

      return event.continuation
        ? { sequence, label: 'run note', text: continuationNote(event) }
        : { sequence, label: 'user input', text: inputText(event) }
    case 'ItemCompleted':
      return itemEvent(event)
    case 'ToolCallFinished':
      return resultEvent(event, sources)
    case 'InstructionsLoaded':
      return undefined
    default: {
      const note = runNote(event, sources.sessions)

      return note ? { sequence, label: 'run note', text: note.message.text } : undefined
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

const withText = (event: ThreadEvent, sources: Sources) => {
  const entry = recallableEvent(event, sources)

  return entry?.text.trim() ? entry : undefined
}

const userSource = (event: ThreadEvent) => {
  switch (event._tag) {
    case 'InputAccepted':
      return true
    case 'InputQueued':
      return !event.continuation && !isWorkerInputId(event.inputId)
    case 'QuestionAnswered':
      return event.reply?._tag !== 'Dismissed' && !isWorkerInputId(event.inputId)
    default:
      return false
  }
}

const userText = (event: ThreadEvent, sources: Sources): RecallableEvent | undefined => {
  if (event._tag !== 'QuestionAnswered') {
    return withText(event, sources)
  }

  const { sequence, reply } = event

  const text =
    reply?._tag === 'Answered'
      ? reply.answers.map(answerLine).filter(Boolean).join('\n')
      : event.text

  return text.trim() ? { sequence, label: 'user answer', text } : undefined
}

function* rangeText(
  events: ReadonlyArray<ThreadEvent>,
  from: number,
  through: number,
  project = withText,
) {
  const sources = recallSources(events)

  for (const stored of events) {
    if (stored.sequence >= from && stored.sequence <= through) {
      const event = project(stored, sources)

      if (event) {
        yield event
      }
    }
  }
}

const rangePage = (entries: Iterable<RecallableEvent>, range: RecallRange) => {
  const { sequence, offset, limit } = range
  const parts: Array<RecallableEvent> = []
  let remaining = limit
  let start = offset

  const more = (sequence: number, offset: number) =>
    Result.succeed(JSON.stringify({ events: parts, next: { ...range, sequence, offset } }))

  for (const event of entries) {
    if (start > 0 && event.sequence !== sequence) {
      return failure(`Event ${sequence} has no text to recall.`)
    }

    if (remaining === 0 || parts.length === rangeEvents) {
      return more(event.sequence, 0)
    }

    const slice = event.text[Symbol.iterator]()
      .drop(start)
      .take(remaining + 1)
      .toArray()

    if (slice.length === 0) {
      return failure(`Offset is outside event ${sequence}.`)
    }

    parts.push({ ...event, text: slice.slice(0, remaining).join('') })

    if (slice.length > remaining) {
      return more(event.sequence, start + remaining)
    }

    remaining -= slice.length

    start = 0
  }

  return parts.length === 0 && offset > 0
    ? failure(`Event ${sequence} has no text to recall.`)
    : Result.succeed(JSON.stringify({ events: parts }))
}

const readEvent = (
  events: ReadonlyArray<ThreadEvent>,
  sequence: number,
  offset: number,
  limit: number,
) => {
  const stored = events.find((candidate) => candidate.sequence === sequence)
  const event = stored && withText(stored, recallSources(events))

  if (!event) {
    return failure(`Event ${sequence} has no text to recall.`)
  }

  const characters: Array<string> = []
  let length = 0

  for (const character of event.text) {
    if (length >= offset && characters.length < limit) {
      characters.push(character)
    }

    length++
  }

  if (offset >= length) {
    return failure(`Offset is outside this event (${length} characters).`)
  }

  const end = offset + characters.length

  return Result.succeed(
    [
      `[${sequence}] ${event.label}`,
      `Characters ${offset}-${end} of ${length}. ${end < length ? `Continue with offset ${end}.` : 'End of the event.'}`,
      '',
      characters.join(''),
    ].join('\n'),
  )
}

const searchHits = (
  stored: ReadonlyArray<ThreadEvent>,
  sources: Sources,
  patterns: ReadonlyArray<RegExp>,
) => {
  const hits: Array<{ stored: ThreadEvent; score: number; start: number }> = []

  for (const original of stored) {
    const event = withText(original, sources)

    if (!event) {
      continue
    }

    let score = 0
    let first = event.text.length

    for (const pattern of patterns) {
      const match = pattern.exec(event.text)

      if (match) {
        score++

        first = Math.min(first, match.index)
      }
    }

    if (score > 0) {
      hits.push({ stored: original, score, start: Math.max(0, first - snippetLead) })
    }
  }

  hits.sort(
    (left, right) => right.score - left.score || right.stored.sequence - left.stored.sequence,
  )

  return hits
}

const searchEvents = (stored: ReadonlyArray<ThreadEvent>, query: string, page: number) => {
  const patterns = searchPatterns(query)

  if (patterns.length === 0) {
    return failure('Use at least one searchable keyword.')
  }

  const sources = recallSources(stored)
  const hits = searchHits(stored, sources, patterns)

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
      ...hits.slice((page - 1) * pageSize, page * pageSize).flatMap(({ stored, start }) => {
        const event = withText(stored, sources)

        if (!event) {
          return []
        }

        const snippet = clipExcerpt(event.text.slice(start, start + snippetWindow), snippetLimit)

        return [`[${event.sequence}] ${event.label}\n${snippet}`]
      }),
    ].join('\n\n'),
  )
}

const readRange = (events: ReadonlyArray<ThreadEvent>, range: RecallRange) => {
  const { sequence, through, userQuery } = range

  if (through < sequence) {
    return failure('through must be at least sequence.')
  }

  if (userQuery === undefined) {
    return rangePage(rangeText(events, sequence, through), range)
  }

  const patterns = searchPatterns(userQuery)

  if (patterns.length === 0) {
    return failure('Use at least one searchable keyword.')
  }

  const inputs = events.filter(userSource)

  const matches = rangeText(inputs, sequence, through, userText).filter(({ text }) =>
    patterns.some((pattern) => pattern.test(text)),
  )

  return rangePage(matches, range)
}

const readSequences = (
  events: ReadonlyArray<ThreadEvent>,
  sequence: number,
  { through, offset = 0, limit = defaultSlice, page, userQuery }: RecallRequest,
) => {
  if (through === undefined && userQuery === undefined) {
    return readEvent(events, sequence, offset, limit)
  }

  if (page !== undefined) {
    return failure('page only applies to query.')
  }

  return readRange(events, {
    sequence,
    through: through ?? events.at(-1)?.sequence ?? sequence,
    offset,
    limit,
    userQuery,
  })
}

export const recallEvents = (
  events: ReadonlyArray<ThreadEvent>,
  request: RecallRequest,
): Result.Result<string, ToolFailure> => {
  const { query, userQuery, sequence, through, page = 1, offset, limit } = request

  if (sequence !== undefined || userQuery !== undefined) {
    return query === undefined
      ? readSequences(events, sequence ?? 1, request)
      : failure('Use query without sequence or userQuery.')
  }

  if (through !== undefined || offset !== undefined || limit !== undefined) {
    return failure('through, offset and limit require sequence.')
  }

  return query === undefined
    ? failure('Use sequence, query or userQuery.')
    : searchEvents(events, query, page)
}
