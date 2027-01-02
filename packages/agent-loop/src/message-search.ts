import { messageTokens } from '@harness/contracts/message-query'
import type { MessageMatch, MessageSearch } from '@harness/contracts/message-search'
import { ThreadSequence } from '@harness/contracts/thread-event'
import { Array as Arr, Clock, Effect, Schema } from 'effect'
import { SqlClient } from 'effect/sql'

import { sourceEvents, sourceFilter } from './log-event-selection.ts'
import { holdsSearchedWords } from './message-filter.ts'
import { messageMatcher } from './message-match.ts'
import { collectBest, rankMessages } from './message-ranking.ts'
import type { SearchableThread } from './message-ranking.ts'
import { messageSnippet, readableText } from './message-text.ts'
import { acceptedEvent } from './thread-event-filters.ts'
import { workerInputPrefixes } from './worker-input-id.ts'

const pageEvents = 8192
const messageHitLimit = 2000
const phraseHitLimit = 10_000
const threadHitLimit = 100
const gradedAtOnce = 64
const matchLimit = 50

type Window = { readonly thread: number; readonly from: number; readonly through: number }

const searchPages = (threads: ReadonlyArray<SearchableThread>) => {
  const pages: Array<Array<Window>> = []
  let page: Array<Window> = []
  let free = pageEvents

  for (const [thread, { last }] of threads.entries()) {
    for (let through = last; through > 0;) {
      const from = Math.max(1, through - free + 1)

      page.push({ thread, from, through })

      free -= through - from + 1

      through = from - 1

      if (free === 0) {
        pages.push(page)

        page = []

        free = pageEvents
      }
    }
  }

  return page.length > 0 ? [...pages, page] : pages
}

const decodeHits = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      thread: Schema.Natural,
      sequence: ThreadSequence,
      source: Schema.Literals(['User', 'Assistant']),
      sentAt: Schema.NullOr(Schema.Number),
      text: Schema.String,
    }),
  ),
)

type PageSearch = {
  readonly threads: ReadonlyArray<SearchableThread>
  readonly holdsWords: ReturnType<typeof holdsSearchedWords>
  readonly perThread: number
}

const readPage = (
  sql: SqlClient.SqlClient,
  { threads, holdsWords, perThread }: PageSearch,
  page: ReadonlyArray<Window>,
  limit: number,
) => {
  const windows = page.map(({ thread, from, through }) => [
    thread,
    threads[thread]?.id,
    from,
    through,
  ])

  const said = sql`json_extract(payload, '$.item.text')`
  const asked = sql`json_extract(payload, '$.text')`

  const fromWorker = sql.or(
    workerInputPrefixes.map(
      (prefix) => sql`instr(json_extract(payload, '$.inputId'), ${prefix}) = 1`,
    ),
  )

  const accepted = sql`
    SELECT a.sequence FROM thread_events a INDEXED BY thread_events_accepted_run
    WHERE a.thread_id = u.id AND ${acceptedEvent(sql, sql`a.payload`)}
      AND json_extract(a.payload, '$.inputId') = u.input
    ORDER BY a.sequence LIMIT 1
  `

  return sql`
    WITH windows AS MATERIALIZED (
      SELECT json_extract(value, '$[0]') AS thread, json_extract(value, '$[1]') AS id,
        json_extract(value, '$[2]') AS low, json_extract(value, '$[3]') AS high
      FROM json_each(${JSON.stringify(windows)})
    ), asked AS (
      SELECT w.thread, w.id, json_extract(payload, '$.inputId') AS input, recorded_at AS sentAt,
        ${asked} AS text
      FROM windows w CROSS JOIN thread_events INDEXED BY thread_events_input_receipt
      WHERE thread_id = w.id AND sequence BETWEEN w.low AND w.high
        AND ${sourceFilter(sql, 'user')}
        AND json_extract(payload, '$._tag') = 'InputQueued'
        AND json_type(payload, '$.continuation') IS NULL
        AND NOT ${fromWorker} AND ${holdsWords(asked)}
    ), hits AS (
      SELECT w.thread, sequence, 'Assistant' AS source, recorded_at AS sentAt, ${said} AS text
      FROM windows w CROSS JOIN ${sourceEvents(sql, 'assistant')}
      WHERE thread_id = w.id AND sequence BETWEEN w.low AND w.high
        AND ${sourceFilter(sql, 'assistant')} AND ${holdsWords(said)}
      UNION ALL
      SELECT u.thread, (${accepted}) AS sequence, 'User' AS source, u.sentAt, u.text FROM asked u
    ), placed AS (
      SELECT *, row_number() OVER (PARTITION BY thread ORDER BY sequence DESC) AS place
      FROM hits WHERE sequence IS NOT NULL
    )
    SELECT thread, sequence, source, sentAt, text FROM placed
    WHERE place <= ${perThread} ORDER BY thread, sequence DESC LIMIT ${limit}
  `.pipe(Effect.flatMap(decodeHits))
}

const gradeHits = Effect.fnUntraced(function* (
  hits: Effect.Success<ReturnType<typeof readPage>>,
  threads: ReadonlyArray<SearchableThread>,
  grade: ReturnType<typeof messageMatcher>,
  best: ReturnType<typeof collectBest>,
) {
  for (const batch of Arr.chunksOf(hits, gradedAtOnce)) {
    for (const { thread: index, text: source, ...hit } of batch) {
      const thread = threads[index]
      const text = readableText(source)
      const graded = grade(text)

      if (thread && graded) {
        best.add({ ...hit, ...graded, thread, text })
      }
    }

    yield* Effect.yieldNow
  }
})

const toMatch = ({ hits, message }: ReturnType<typeof rankMessages>[number]): MessageMatch => ({
  thread: message.thread.id,
  sequence: message.sequence,
  source: message.source,
  sentAt: message.sentAt,
  quality: message.quality,
  snippet: messageSnippet(message.text, message.offset),
  hits,
})

export const searchMessages = Effect.fn('harness.messages.search')(function* (
  { query, limit = matchLimit }: MessageSearch,
  threads: ReadonlyArray<SearchableThread>,
) {
  const { long, words, exact } = messageTokens(query)

  if (long.length === 0) {
    return []
  }

  const sql = yield* SqlClient.SqlClient
  const phrase = exact && words.length > 1
  const grade = messageMatcher(query)
  const best = collectBest()

  const search = {
    threads,
    holdsWords: holdsSearchedWords(sql, query),
    perThread: phrase ? phraseHitLimit : threadHitLimit,
  }

  let free = phrase ? phraseHitLimit : messageHitLimit

  for (const page of searchPages(threads)) {
    const hits = yield* readPage(sql, search, page, free)

    yield* gradeHits(hits, threads, grade, best)

    free -= hits.length

    if (free <= 0) {
      break
    }
  }

  return rankMessages(best.found(), yield* Clock.currentTimeMillis)
    .slice(0, limit)
    .map(toMatch)
})
