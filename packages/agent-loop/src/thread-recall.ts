import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Result } from 'effect'

import { clipExcerpt } from './event-text.ts'
import { recordPart, recordSnippet, recordUnits } from './quoted-record.ts'
import { rangeText, recallSources, withText } from './recall-records.ts'
import type { RecallableEvent } from './recall-records.ts'
import { ToolFailure } from './tool-registry.ts'
import { topicEvents, topicOverview, topicPattern } from './topic-recall.ts'
import { matchingUserInputs, userRecord } from './user-input-recall.ts'

export { recallToolName } from './recall-records.ts'

type RecallRequest = {
  readonly query?: string
  readonly topic?: string
  readonly userQuery?: string
  readonly includeFollowing?: boolean
  readonly asOf?: number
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
  readonly topic: string | undefined
  readonly userQuery: string | undefined
  readonly includeFollowing: boolean | undefined
  readonly asOf: number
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

const charactersOf = ({ text, quoted }: RecallableEvent) => (quoted ? recordUnits(quoted) : text)

const partOf = ({ quoted }: RecallableEvent, start: number, characters: ReadonlyArray<string>) =>
  quoted ? recordPart(quoted, start, start + characters.length) : characters.join('')

const fitting = (characters: ReadonlyArray<string>, room: number, first: boolean) => {
  let used = 0
  let count = 0

  for (const character of characters) {
    const size = Array.from(character).length

    if (used + size > room && !(first && count === 0)) {
      break
    }

    used += size

    count += 1
  }

  return { used, count }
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

    if (parts.length === rangeEvents) {
      return more(event.sequence, 0)
    }

    const slice = Iterator.from(charactersOf(event))
      .drop(start)
      .take(remaining + 1)
      .toArray()

    if (slice.length === 0) {
      return failure(`Offset is outside event ${sequence}.`)
    }

    const { used, count } = fitting(slice, remaining, parts.length === 0)

    if (count === 0) {
      return more(event.sequence, 0)
    }

    const { quoted: _quoted, ...shown } = event

    parts.push({ ...shown, text: partOf(event, start, slice.slice(0, count)) })

    if (slice.length > count) {
      return more(event.sequence, start + count)
    }

    remaining = Math.max(0, remaining - used)

    start = 0
  }

  return parts.length === 0 && offset > 0
    ? failure(`Event ${sequence} has no text to recall.`)
    : Result.succeed(JSON.stringify({ events: parts }))
}

const sharedRecord = (event: ThreadEvent, sources: ReturnType<typeof recallSources>) =>
  event._tag === 'ToolCallFinished' ||
  (event._tag === 'ItemCompleted' && event.item._tag === 'AssistantText')
    ? withText(event, sources)
    : userRecord(event, sources.accepted)

const readEvent = (
  events: ReadonlyArray<ThreadEvent>,
  sequence: number,
  offset: number,
  limit: number,
  shared = false,
) => {
  const stored = events.find((candidate) => candidate.sequence === sequence)
  const sources = recallSources(events)

  const event = stored && (shared ? sharedRecord(stored, sources) : withText(stored, sources))

  if (!event) {
    return failure(`Event ${sequence} has no text to recall.`)
  }

  const characters: Array<string> = []
  let length = 0

  for (const character of charactersOf(event)) {
    if (length >= offset && characters.length < limit) {
      characters.push(character)
    }

    length++
  }

  if (offset >= length) {
    return failure(`Offset is outside this event (${length} characters).`)
  }

  const shown = characters.slice(0, fitting(characters, limit, true).count)
  const end = offset + shown.length

  return Result.succeed(
    [
      `[${sequence}] ${event.label}`,
      `Characters ${offset}-${end} of ${length}. ${end < length ? `Continue with offset ${end}.` : 'End of the event.'}`,
      '',
      partOf(event, offset, shown),
    ].join('\n'),
  )
}

export const readReferencedEvent = (
  events: ReadonlyArray<ThreadEvent>,
  sequence: number,
  offset = 0,
  limit = defaultSlice,
) => readEvent(events, sequence, offset, limit, true)

const searchHits = (
  stored: ReadonlyArray<ThreadEvent>,
  sources: ReturnType<typeof recallSources>,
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

export const searchEvents = (stored: ReadonlyArray<ThreadEvent>, query: string, page: number) => {
  const patterns = searchPatterns(query)

  if (patterns.length === 0) {
    return failure('Use at least one searchable keyword.')
  }

  const sources = recallSources(stored)
  const hits = searchHits(stored, sources, patterns)

  if (hits.length === 0) {
    return Result.succeed({ text: 'No matching events in this thread.', sequences: [] })
  }

  const pages = Math.ceil(hits.length / pageSize)

  if (page > pages) {
    return failure(`Page is outside the range 1-${pages}.`)
  }

  const selected = hits.slice((page - 1) * pageSize, page * pageSize)

  const snippets = selected.flatMap(({ stored, start }) => {
    const event = withText(stored, sources)

    if (!event) {
      return []
    }

    const snippet = event.quoted
      ? recordSnippet(event.quoted, start, snippetLimit)
      : clipExcerpt(event.text.slice(start, start + snippetWindow), snippetLimit)

    return [`[${event.sequence}] ${event.label}\n${snippet}`]
  })

  return Result.succeed({
    sequences: selected.map(({ stored }) => stored.sequence),
    text: [
      `Page ${page}/${pages}. Matching events: ${hits.length}.`,
      'Snippets are parts of stored events. Pass a sequence to read the full text.',
      ...snippets,
    ].join('\n\n'),
  })
}

const isRange = ({ through, topic, userQuery }: RecallRequest) =>
  through !== undefined || topic !== undefined || userQuery !== undefined

export const recallSequence = (request: RecallRequest) =>
  request.query === undefined && !isRange(request) ? request.sequence : undefined

const readRange = (history: ReadonlyArray<ThreadEvent>, range: RecallRange, overview: boolean) => {
  const { sequence, through, topic, userQuery, asOf } = range

  if (through < sequence) {
    return failure('through must be at least sequence.')
  }

  if (userQuery !== undefined) {
    const patterns = searchPatterns(userQuery)

    return patterns.length === 0
      ? failure('Use at least one searchable keyword.')
      : rangePage(
          matchingUserInputs(
            history,
            { ...range, following: range.includeFollowing ? 1 : 0 },
            patterns,
          ),
          range,
        )
  }

  const events =
    history.at(-1)?.sequence === asOf ? history : history.filter((event) => event.sequence <= asOf)

  if (topic === undefined) {
    return rangePage(rangeText(events, sequence, through), range)
  }

  const patterns = topicPattern(topic)

  if (patterns.length === 0) {
    return failure('Use at least one searchable keyword.')
  }

  const matches = topicEvents(events, range, patterns)

  return overview ? Result.succeed(topicOverview(matches, topic, asOf)) : rangePage(matches, range)
}

const isOverview = (request: RecallRequest) =>
  request.through === undefined && request.limit === undefined && request.offset === undefined

const readSequences = (events: ReadonlyArray<ThreadEvent>, request: RecallRequest) => {
  const { sequence = 1, offset = 0, limit = defaultSlice } = request

  if (!isRange(request)) {
    return readEvent(events, sequence, offset, limit)
  }

  const last = events.at(-1)?.sequence ?? sequence
  const asOf = Math.min(request.asOf ?? last, last)

  return readRange(
    events,
    {
      sequence,
      through: request.through ?? asOf,
      offset,
      limit,
      topic: request.topic,
      userQuery: request.userQuery,
      includeFollowing: request.includeFollowing,
      asOf,
    },
    isOverview(request),
  )
}

const validateRead = (request: RecallRequest) => {
  const { topic, userQuery, page, includeFollowing, asOf } = request

  if (topic !== undefined && userQuery !== undefined) {
    return 'Use topic or userQuery separately.'
  }

  if (page !== undefined) {
    return 'page only applies to query.'
  }

  if (includeFollowing !== undefined && userQuery === undefined) {
    return 'includeFollowing requires userQuery.'
  }

  return asOf !== undefined && !isRange(request)
    ? 'asOf requires a range, topic or userQuery.'
    : undefined
}

export const recallEvents = (
  events: ReadonlyArray<ThreadEvent>,
  request: RecallRequest,
): Result.Result<string, ToolFailure> => {
  const { query, page, ...read } = request

  if (query !== undefined) {
    return Object.values(read).some((value) => value !== undefined)
      ? failure(
          'Use query with page only. For user messages, use userQuery. limit counts characters.',
        )
      : Result.map(searchEvents(events, query, page ?? 1), (result) => result.text)
  }

  if (read.sequence === undefined && read.userQuery === undefined && read.topic === undefined) {
    return failure('Use a topic string, query, userQuery or sequence.')
  }

  const issue = validateRead(request)

  return issue ? failure(issue) : readSequences(events, request)
}
