import { ThreadId } from '@harness/contracts/ids'
import { RecordedAt, StoredThreadEventData, ThreadSequence } from '@harness/contracts/thread-event'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Effect, Option, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'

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

const TailRow = Schema.Struct({
  ...EventRow.fields,
  payload: Schema.NullOr(EventRow.fields.payload),
})

export type SavedRow = typeof TailRow.Encoded

const decodeTail = Schema.decodeUnknownEffect(Schema.Array(TailRow))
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

const decodeHistory = (rows: ReadonlyArray<SavedRow>, after: number) => {
  if (after !== 0) {
    return decodeTail(rows)
  }

  const parsed = parseRows(rows)

  return Option.isSome(parsed) ? decodeBatch(parsed.value) : decodeRows(rows)
}

export const readHistoryRows = Effect.fnUntraced(function* (
  rows: ReadonlyArray<SavedRow>,
  after: number,
) {
  const events: Array<ThreadEvent> = []
  const sizes = new Uint32Array(rows.length - (rows[0]?.payload === null ? 1 : 0))
  let characters = 0

  for (let offset = 0; offset < rows.length; offset += batchSize) {
    if (offset > 0) {
      yield* Effect.yieldNow
    }

    const batch = rows.slice(offset, offset + batchSize)
    const decoded = yield* decodeHistory(batch, after)

    for (const [index, { sequence, recordedAt, payload }] of decoded.entries()) {
      if (payload !== null) {
        const size = batch[index]?.payload?.length ?? 0

        sizes[events.length] = size

        characters += size

        events.push(toEvent({ sequence, recordedAt, payload }))
      }
    }
  }

  return { events, sizes, characters }
})

const encodeThread = Schema.encodeEffect(ThreadId)

export const readSavedHistory = (sql: SqlClient.SqlClient) =>
  Effect.fnUntraced(function* (threadId: ThreadId, selection: 'All' | 'User' = 'All') {
    const id = yield* encodeThread(threadId)

    const filter =
      selection === 'User'
        ? sql`AND json_extract(payload, '$._tag') IN ('InputQueued', 'InputAccepted', 'QuestionAnswered')`
        : sql``

    const rows = yield* sql<SavedRow>`
      SELECT sequence, payload, recorded_at AS recordedAt
      FROM thread_events WHERE thread_id = ${id} ${filter} ORDER BY sequence
    `

    return (yield* readHistoryRows(rows, 0)).events
  })
