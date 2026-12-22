import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Effect } from 'effect'

import { clipExcerpt } from './event-text.ts'
import { recallSources, withText } from './recall-records.ts'
import type { RecallableEvent } from './recall-records.ts'
import { makeThreadLogIndex, logCharacterLimit } from './thread-log-index.ts'
import { ToolFailure } from './tool-registry.ts'
import { userRecord } from './user-input-recall.ts'

type Source = 'user' | 'assistant' | 'tool'

type RecordText = RecallableEvent & { readonly recordedAt: number | null }

export const logRecordLimit = 16_384

export type LogBounds = {
  readonly from?: number
  readonly through?: number
}

export type LogQuery = LogBounds & {
  readonly search?: string
  readonly source?: Source
  readonly limit?: number
}

const recordSource = (event: ThreadEvent) => {
  switch (event._tag) {
    case 'InputQueued':
    case 'QuestionAnswered':
      return 'user'
    case 'ItemCompleted':
      return event.item._tag === 'AssistantText' ? 'assistant' : undefined
    case 'ToolCallFinished':
      return 'tool'
    default:
      return undefined
  }
}

const selectedSource = (event: ThreadEvent, query: LogQuery) => {
  const { from = 1, through = Number.MAX_SAFE_INTEGER } = query

  if (event.sequence < from || event.sequence > through) {
    return undefined
  }

  const source = recordSource(event)

  return query.source === undefined || query.source === source ? source : undefined
}

const collect = (events: ReadonlyArray<ThreadEvent>, query: LogQuery) => {
  const sources = recallSources(events)
  const counts = { user: 0, assistant: 0, tool: 0 }
  const records: Array<RecordText> = []
  let characters = 0

  for (const event of events) {
    const source = selectedSource(event, query)

    if (!source) {
      continue
    }

    const record =
      source === 'user' ? userRecord(event, sources.accepted) : withText(event, sources)

    if (record) {
      counts[source]++

      characters += record.text.length

      if (records.length >= logRecordLimit || characters > logCharacterLimit) {
        return undefined
      }

      records.push({ ...record, recordedAt: event.recordedAt })
    }
  }

  return { records, counts, characters }
}

export const logRoom = (events: ReadonlyArray<ThreadEvent>, query: LogQuery) =>
  logCharacterLimit - (collect(events, query)?.characters ?? logCharacterLimit)

const preview = (event: RecordText, excerpt = event.text) => ({
  ...event,
  text: clipExcerpt(excerpt, 400).toWellFormed(),
  ...((excerpt !== event.text || excerpt.length > 400) && { truncated: true }),
})

const fail = (message: string) => Effect.fail(new ToolFailure({ message }))

export const makeThreadLog = Effect.map(makeThreadLogIndex, (search) =>
  Effect.fnUntraced(function* (
    thread: ThreadId,
    events: ReadonlyArray<ThreadEvent>,
    query: LogQuery,
  ) {
    const { from = 1, through, limit = 5 } = query

    if (through !== undefined && through < from) {
      return yield* fail('Log through must be at least from.')
    }

    const projection = collect(events, query)

    if (!projection) {
      return yield* fail('Log exceeds the index budget. Narrow from, through or source.')
    }

    const { counts, records } = projection

    if (query.search === undefined) {
      return {
        counts,
        events: records
          .slice(-limit)
          .reverse()
          .map((entry) => preview(entry)),
        more: records.length > limit,
      }
    }

    const words = new Set(query.search.match(/[\p{L}\p{N}\p{M}]+/gu))

    if (words.size === 0 || words.size > 16) {
      return yield* fail('Search for 1 to 16 words.')
    }

    const expression = Array.from(words, (word) => `"${word}"`).join(' OR ')

    const hits = yield* search(
      thread,
      records.map((record) => record.text),
      projection.characters,
      expression,
      limit + 1,
    )

    const matches = hits.slice(0, limit).flatMap(({ position, excerpt }) => {
      const record = records[position]

      return record ? [preview(record, excerpt)] : []
    })

    return { counts, events: matches, more: hits.length > limit }
  }),
)
