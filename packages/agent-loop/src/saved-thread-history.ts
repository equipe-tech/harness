import { ThreadId } from '@harness/contracts/ids'
import { RecordedAt, StoredThreadEventData, ThreadSequence } from '@harness/contracts/thread-event'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Array as Arr, Effect, Option, Schema, SchemaIssue } from 'effect'
import type { SqlClient, Statement } from 'effect/sql'

import { compressReply, shareReplies } from './history-compression.ts'
import { parseEventPayload } from './stored-tool-output.ts'
import type { StoredPayload } from './stored-tool-output.ts'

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

export type SavedRow = (typeof EventRow.Encoded & StoredPayload) | typeof Anchor.Encoded

const decodeAnchor = Schema.decodeUnknownEffect(Anchor)

const decodeBatch = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ ...EventRow.fields, payload: StoredThreadEventData })),
)

const parsePayload = Option.liftThrowable(parseEventPayload)

type ParsedRow = Pick<SavedRow, 'sequence' | 'recordedAt'> & {
  readonly payload: unknown
  readonly characters: number
  readonly output: StoredPayload['output_zstd']
}

const nextBatch = (rows: ReadonlyArray<SavedRow>, start: number) => {
  const stop = Math.min(rows.length, start + batchSize)
  const batch: Array<ParsedRow> = []
  let remaining = batchCharacters

  for (let index = start; index < stop && remaining > 0; index++) {
    const row = Arr.getUnsafe(rows, index)
    const parsed = row.payload === null ? undefined : Option.getOrUndefined(parsePayload(row))

    if (!parsed) {
      const message = `Invalid thread event payload at sequence ${row.sequence}.`

      return Effect.fail(new Schema.SchemaError(new SchemaIssue.InvalidValue({ message })))
    }

    remaining -= parsed.characters

    batch.push({
      sequence: row.sequence,
      recordedAt: row.recordedAt,
      payload: parsed.value,
      characters: parsed.characters,
      output: row.payload === null ? undefined : row.output_zstd,
    })
  }

  return Effect.succeed(batch)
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

  const append = (event: ThreadEvent, { characters: length, output }: ParsedRow) => {
    const index = events.length

    sizes[index] = length

    characters += length

    events.push(event)

    const pack = characters > textAllowance ? compressReply(event, output) : undefined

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

    const batch = yield* nextBatch(rows, offset)
    const decoded = yield* decodeBatch(batch)

    for (const [index, row] of decoded.entries()) {
      append(toEvent(row), Arr.getUnsafe(batch, index))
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

export const readSavedHistory = (
  sql: SqlClient.SqlClient,
  recordedAt: Statement.Fragment = sql`recorded_at`,
) =>
  Effect.fnUntraced(function* (threadId: ThreadId) {
    const id = yield* encodeThread(threadId)

    const rows = yield* sql<SavedRow>`
      SELECT *, ${recordedAt} AS recordedAt
      FROM thread_events WHERE thread_id = ${id} ORDER BY sequence
    `

    return (yield* readHistoryRows(rows, 0)).events
  })
