import { Database } from 'bun:sqlite'

import { ThreadId } from '@harness/contracts/ids'
import { RecordedAt, StoredThreadEventData, ThreadSequence } from '@harness/contracts/thread-event'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Schema } from 'effect'

import { appendEvents } from '../../../packages/agent-loop/src/database-worker-append.ts'
import {
  decodeBlock,
  encodeBlock,
  encodeRawOutput,
  parseRow,
  projectedEvent,
  separateOutputs,
} from './event-encoding.ts'
import type { EncodedEvent, EventBlock, JsonRow, StorageFormat } from './event-encoding.ts'
import type { GatePosition } from './event-gate.ts'

export const thread = ThreadId.make('harness-storage')

const span = 2 ** 32
const slot = 1
const base = slot * span

export type StorageBatch = GatePosition & {
  readonly events: ReadonlyArray<ThreadEventData>
  readonly recordedAt: number
}

const encodeBatch = Schema.encodeUnknownSync(
  Schema.Struct({
    threadId: ThreadId,
    recordedAt: RecordedAt,
    events: Schema.Array(StoredThreadEventData),
  }),
)

const decodeRows = Schema.decodeUnknownSync(
  Schema.Array(
    Schema.Struct({
      sequence: ThreadSequence,
      recordedAt: RecordedAt,
      payload: StoredThreadEventData,
    }),
  ),
)

export const openStorage = (path: string, readonly: boolean) => {
  const db = new Database(path, { readonly, create: false })

  db.exec('PRAGMA cache_size = -65536; PRAGMA mmap_size = 268435456; PRAGMA temp_store = MEMORY')

  if (!readonly) {
    db.exec(
      'PRAGMA journal_mode = WAL; PRAGMA journal_size_limit = 8388608; PRAGMA wal_autocheckpoint = 0',
    )
  }

  return db
}

export const checkpoint = (db: Database) => {
  if (db.query<{ busy: number }, []>('PRAGMA wal_checkpoint(TRUNCATE)').get()?.busy !== 0) {
    throw new Error('SQLite checkpoint failed')
  }
}

export const setupFormat = (db: Database, format: StorageFormat) => {
  if (format === 'outputs-raw') {
    db.exec('ALTER TABLE thread_events RENAME COLUMN output_zstd TO body')
  } else if (format !== 'outputs-zstd') {
    db.exec('ALTER TABLE thread_events DROP COLUMN output_zstd')
  }

  if (format !== 'inline-json' && !separateOutputs(format)) {
    db.exec(`CREATE TABLE event_slots (slot INTEGER PRIMARY KEY, thread_id TEXT NOT NULL UNIQUE);
      CREATE TABLE event_blocks (
        id INTEGER PRIMARY KEY, first INTEGER NOT NULL, sequence INTEGER NOT NULL,
        turn INTEGER NOT NULL, recorded_at INTEGER NOT NULL, packed INTEGER NOT NULL, body BLOB NOT NULL
      )`)

    db.query('INSERT INTO event_slots VALUES (?, ?)').run(slot, thread)
  }

  checkpoint(db)
}

const begin = (db: Database) => {
  db.run('BEGIN IMMEDIATE')

  return Promise.resolve()
}

const buildBlocks = (
  format: StorageFormat,
  position: GatePosition,
  events: ReadonlyArray<EncodedEvent>,
) => {
  if (separateOutputs(format) || format === 'inline-json') {
    return []
  }

  const groups = format === 'row-zstd' ? events.map((event) => [event]) : [events]

  return groups.map((group, index) => ({
    first: position.first + index,
    last: position.first + index + group.length - 1,
    ...encodeBlock(format, position, group),
  }))
}

const appendBlocks = async (db: Database, format: StorageFormat, batch: StorageBatch) => {
  const { events, recordedAt } = encodeBatch({ ...batch, threadId: thread })
  const blocks = buildBlocks(format, batch, events)
  const outputs = separateOutputs(format)

  const rows = outputs
    ? events.map(encodeRawOutput)
    : events.map((event) => ({
        payload: format === 'inline-json' ? JSON.stringify(event) : projectedEvent(event),
        body: null,
      }))

  await begin(db)

  try {
    const current = db
      .query<{ maxSeq: number }, [string]>(
        'SELECT COALESCE(MAX(sequence), 0) AS maxSeq FROM thread_events WHERE thread_id = ?',
      )
      .get(thread)

    if (current?.maxSeq !== batch.first - 1) {
      throw new Error('Unexpected sequence')
    }

    const insert = db.query(
      outputs
        ? 'INSERT INTO thread_events (thread_id, sequence, payload, recorded_at, body) VALUES (?, ?, ?, ?, ?)'
        : 'INSERT INTO thread_events (thread_id, sequence, payload, recorded_at) VALUES (?, ?, ?, ?)',
    )

    const receipts = rows.map(({ payload, body }, index) => {
      const next = batch.first + index

      const result = outputs
        ? insert.run(thread, next, payload, recordedAt, body)
        : insert.run(thread, next, payload, recordedAt)

      if (result.changes !== 1) {
        throw new Error('Missing event')
      }

      return { sequence: ThreadSequence.make(next), recordedAt }
    })

    for (const { first, last, packed, body } of blocks) {
      db.query('INSERT INTO event_blocks VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        base + last,
        first,
        batch.sequence,
        batch.turn,
        recordedAt,
        packed,
        body,
      )
    }

    db.query('COMMIT').run()

    return receipts
  } catch (error) {
    if (db.inTransaction) {
      db.run('ROLLBACK')
    }

    throw error
  }
}

export const appendBatch = async (db: Database, format: StorageFormat, batch: StorageBatch) => {
  if (format !== 'outputs-zstd') {
    return appendBlocks(db, format, batch)
  }

  const { events, recordedAt } = batch

  const {
    value: [result],
  } = await appendEvents(db, [{ threadId: thread, events, recordedAt }], begin)

  if (result?._tag !== 'Committed') {
    throw new Error('Current writer rejected batch')
  }

  return result.receipts
}

const readBlocks = (db: Database, format: StorageFormat, first: number, last: number) => {
  const rows = db
    .query<EventBlock, [number, number, number, number, number]>(
      `SELECT first, id - ? AS last, sequence, turn, recorded_at AS recordedAt, packed, body
       FROM event_blocks WHERE id BETWEEN ? AND
       COALESCE((SELECT MIN(id) FROM event_blocks WHERE id BETWEEN ? AND ?), ?) ORDER BY id`,
    )
    .all(base, base + first, base + last, base + span - 1, base + span - 1)

  const events: Array<{ sequence: number; recordedAt: number; payload: unknown }> = []

  for (const block of rows) {
    const decoded = decodeBlock(format, block)

    if (block.last - block.first + 1 !== decoded.length) {
      throw new Error('Incomplete block')
    }

    for (const [index, payload] of decoded.entries()) {
      const sequence = block.first + index

      if (sequence >= first && sequence <= last) {
        events.push({ sequence, recordedAt: block.recordedAt, payload })
      }
    }
  }

  return events
}

export const replay = (db: Database, format: StorageFormat, first: number, last: number) => {
  if (format !== 'inline-json' && !separateOutputs(format)) {
    return decodeRows(readBlocks(db, format, first, last))
  }

  const column =
    format === 'inline-json' ? '' : format === 'outputs-zstd' ? ', output_zstd AS body' : ', body'

  const rows = db
    .query<JsonRow, [string, number, number]>(
      `SELECT sequence, recorded_at AS recordedAt, payload${column}
       FROM thread_events WHERE thread_id = ? AND sequence BETWEEN ? AND ? ORDER BY sequence`,
    )
    .all(thread, first, last)

  return decodeRows(rows.map((row) => parseRow(row, format)))
}
