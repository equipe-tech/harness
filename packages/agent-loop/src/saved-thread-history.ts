import type { ThreadId } from '@harness/contracts/ids'
import { RecordedAt, StoredThreadEventData, ThreadSequence } from '@harness/contracts/thread-event'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Array as Arr, Effect, Option, Schema, SchemaIssue } from 'effect'
import type { SqlClient, Statement } from 'effect/sql'

import { activeRows } from './active-history.ts'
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

const isFullBatch = (count: number, characters: number) =>
  count >= batchSize || characters >= batchCharacters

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
  const batch: Array<ParsedRow> = []
  let characters = 0

  for (let index = start; index < rows.length && !isFullBatch(batch.length, characters); index++) {
    const row = Arr.getUnsafe(rows, index)
    const parsed = row.payload === null ? undefined : Option.getOrUndefined(parsePayload(row))

    if (!parsed) {
      const message = `Invalid thread event payload at sequence ${row.sequence}.`

      return Effect.fail(new Schema.SchemaError(new SchemaIssue.InvalidValue({ message })))
    }

    characters += parsed.characters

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

const makeTail = (length: number, after: number, textAllowance: number) => {
  const events: Array<ThreadEvent> = []
  const sizes = new Uint32Array(length)
  const pending: Array<Effect.Effect<void>> = []
  let batchStart = 0
  let characters = 0
  let sharedCharacters = 0

  const append = (event: ThreadEvent, size: number, output: StoredPayload['output_zstd']) => {
    const index = events.length

    sizes[index] = size

    characters += size

    events.push(event)

    const pack = characters > textAllowance ? compressReply(event, output) : undefined

    if (pack) {
      pending.push(
        Effect.map(pack, (reply) => {
          sizes[index] = size - reply.saved

          characters -= reply.saved

          events[index] = reply.event
        }),
      )
    }
  }

  const finishBatch = Effect.fnUntraced(function* () {
    if (after === 0) {
      sharedCharacters += shareReplies(events, batchStart)
    }

    batchStart = events.length

    if (pending.length > 0) {
      yield* Effect.all(pending, { concurrency: parallelReplies, discard: true })

      pending.length = 0
    }
  })

  return {
    append,
    finishBatch,
    read: () => ({ events, sizes, characters, sharedCharacters }),
  }
}

type CommittedEvent = {
  readonly event: ThreadEvent
  readonly characters: number
  readonly output_zstd?: StoredPayload['output_zstd']
}

export const readCommittedEvents = Effect.fnUntraced(function* (
  entries: ReadonlyArray<CommittedEvent>,
  after: number,
  textAllowance: number,
) {
  const tail = makeTail(entries.length, after, textAllowance)
  let count = 0
  let characters = 0

  for (const { event, characters: size, output_zstd: output } of entries) {
    tail.append(event, size, output)

    count += 1

    characters += size

    if (isFullBatch(count, characters)) {
      yield* tail.finishBatch()

      count = 0

      characters = 0
    }
  }

  yield* tail.finishBatch()

  return tail.read()
})

export const readHistoryRows = Effect.fnUntraced(function* (
  rows: ReadonlyArray<SavedRow>,
  after: number,
  textAllowance: number = Infinity,
) {
  const [first] = rows
  const start = isAnchor(first, after) ? 1 : 0

  if (start > 0) {
    yield* decodeAnchor(first)
  }

  const tail = makeTail(rows.length - start, after, textAllowance)

  for (let offset = start; offset < rows.length;) {
    if (offset > start) {
      yield* Effect.yieldNow
    }

    const batch = yield* nextBatch(rows, offset)
    const decoded = yield* decodeBatch(batch)

    for (const [index, row] of decoded.entries()) {
      const { characters, output } = Arr.getUnsafe(batch, index)

      tail.append(toEvent(row), characters, output)
    }

    yield* tail.finishBatch()

    offset += batch.length
  }

  return tail.read()
})

export const readActiveHistory = (
  saved: ReadonlyArray<SavedRow>,
  after: number,
  textAllowance?: number,
) => readHistoryRows(after === 0 ? activeRows(saved) : saved, after, textAllowance)

export const readSavedHistory = (
  sql: SqlClient.SqlClient,
  recordedAt: Statement.Fragment = sql`recorded_at`,
) =>
  Effect.fnUntraced(function* (threadId: ThreadId) {
    const rows = yield* sql<SavedRow>`
      SELECT *, ${recordedAt} AS recordedAt
      FROM thread_events WHERE thread_id = ${threadId} ORDER BY sequence
    `

    return (yield* readActiveHistory(rows, 0)).events
  })
