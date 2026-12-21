import { ThreadId } from '@harness/contracts/ids'
import { RecordedAt, StoredThreadEventData, ThreadSequence } from '@harness/contracts/thread-event'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Effect, Option, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'

import { compressReply, shareReplies } from './history-compression.ts'

export const EventRow = Schema.Struct({
  sequence: ThreadSequence,
  recordedAt: RecordedAt,
  payload: Schema.fromJsonString(StoredThreadEventData),
})

export const toEvent = ({ sequence, payload, recordedAt }: typeof EventRow.Type): ThreadEvent => ({
  ...payload,
  sequence,
  recordedAt,
})

const batchSize = 1024
const batchCharacters = 1024 * 1024
const parallelReplies = 32

const Anchor = Schema.Struct({
  ...EventRow.fields,
  payload: Schema.Null,
})

export type SavedRow = typeof EventRow.Encoded | typeof Anchor.Encoded

const decodeAnchor = Schema.decodeUnknownEffect(Anchor)
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(EventRow))

const decodeBatch = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ ...EventRow.fields, payload: StoredThreadEventData })),
)

const parseRows = Option.liftThrowable((rows: ReadonlyArray<SavedRow>) =>
  rows.map(({ sequence, recordedAt, payload }) => {
    const data: unknown = typeof payload === 'string' ? JSON.parse(payload) : null

    return { sequence, recordedAt, payload: data }
  }),
)

const decodeHistory = (rows: ReadonlyArray<SavedRow>) => {
  const parsed = parseRows(rows)

  return Option.isSome(parsed) ? decodeBatch(parsed.value) : decodeRows(rows)
}

const nextBatch = (rows: ReadonlyArray<SavedRow>, start: number) => {
  const stop = Math.min(rows.length, start + batchSize)
  let end = start
  let remaining = batchCharacters

  while (end < stop && remaining > 0) {
    remaining -= rows[end]?.payload?.length ?? 0

    end++
  }

  return rows.slice(start, end)
}

const isAnchor = (row: SavedRow | undefined, after: number) =>
  row?.payload === null && row.sequence === after

export const readHistoryRows = Effect.fnUntraced(function* (
  rows: ReadonlyArray<SavedRow>,
  after: number,
  textAllowance = Infinity,
) {
  const [first] = rows
  const start = isAnchor(first, after) ? 1 : 0

  if (start > 0) {
    yield* decodeAnchor(first)
  }

  const events: Array<ThreadEvent> = []
  const sizes = new Uint32Array(rows.length - start)
  const pending: Array<Effect.Effect<void>> = []
  let characters = 0
  let sharedCharacters = 0

  const append = (event: ThreadEvent, row: SavedRow | undefined) => {
    const length = row?.payload?.length ?? 0
    const index = events.length

    sizes[index] = length

    characters += length

    events.push(event)

    const pack = characters > textAllowance ? compressReply(event) : undefined

    if (pack) {
      pending.push(
        Effect.map(pack, (reply) => {
          sizes[index] = length - reply.saved

          characters -= reply.saved

          events[index] = reply.event
        }),
      )
    }
  }

  for (let offset = start; offset < rows.length;) {
    if (offset > start) {
      yield* Effect.yieldNow
    }

    const batch = nextBatch(rows, offset)
    const decoded = yield* decodeHistory(batch)

    for (const [index, row] of decoded.entries()) {
      append(toEvent(row), batch[index])
    }

    if (after === 0) {
      sharedCharacters += shareReplies(events, offset - start)
    }

    offset += batch.length

    if (pending.length > 0) {
      yield* Effect.all(pending, { concurrency: parallelReplies, discard: true })

      pending.length = 0
    }
  }

  return { events, sizes, characters, sharedCharacters }
})

const encodeThread = Schema.encodeEffect(ThreadId)

export const readSavedHistory = (sql: SqlClient.SqlClient) =>
  Effect.fnUntraced(function* (threadId: ThreadId) {
    const id = yield* encodeThread(threadId)

    const rows = yield* sql<SavedRow>`
      SELECT sequence, payload, recorded_at AS recordedAt
      FROM thread_events WHERE thread_id = ${id} ORDER BY sequence
    `

    return (yield* readHistoryRows(rows, 0)).events
  })
