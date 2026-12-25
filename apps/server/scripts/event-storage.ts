import { Database } from 'bun:sqlite'

import { ThreadId } from '@harness/contracts/ids'
import { RecordedAt, StoredThreadEventData, ThreadSequence } from '@harness/contracts/thread-event'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Schema } from 'effect'

import { appendEvents } from '../../../packages/agent-loop/src/database-worker-append.ts'
import { parseEventPayload } from '../../../packages/agent-loop/src/stored-tool-output.ts'

export const formats = ['inline-json', 'outputs-zstd'] as const

export type StorageFormat = (typeof formats)[number]

export const thread = ThreadId.make('harness-storage')

export type StorageBatch = {
  readonly first: number
  readonly turn: number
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
  if (format === 'inline-json') {
    db.exec('ALTER TABLE thread_events DROP COLUMN output_zstd')
  }

  checkpoint(db)
}

const begin = (db: Database) => {
  db.run('BEGIN IMMEDIATE')

  return Promise.resolve()
}

const appendInline = async (db: Database, batch: StorageBatch) => {
  const { events, recordedAt } = encodeBatch({ ...batch, threadId: thread })
  const payloads = events.map((event) => JSON.stringify(event))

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
      'INSERT INTO thread_events (thread_id, sequence, payload, recorded_at) VALUES (?, ?, ?, ?)',
    )

    const receipts = payloads.map((payload, index) => {
      const next = batch.first + index

      if (insert.run(thread, next, payload, recordedAt).changes !== 1) {
        throw new Error('Missing event')
      }

      return { sequence: ThreadSequence.make(next), recordedAt }
    })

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
  if (format === 'inline-json') {
    return appendInline(db, batch)
  }

  const { events, recordedAt } = batch

  const [result] = await appendEvents(db, [{ threadId: thread, events, recordedAt }], begin)

  if (result?._tag !== 'Committed') {
    throw new Error('Current writer rejected batch')
  }

  return result.receipts
}

export const replay = (db: Database, format: StorageFormat, first: number, last: number) => {
  const output = format === 'inline-json' ? 'NULL' : 'output_zstd'

  const rows = db
    .query<
      { sequence: number; recordedAt: number; payload: string; output_zstd: Uint8Array | null },
      [string, number, number]
    >(
      `SELECT sequence, recorded_at AS recordedAt, payload, ${output} AS output_zstd
       FROM thread_events WHERE thread_id = ? AND sequence BETWEEN ? AND ? ORDER BY sequence`,
    )
    .all(thread, first, last)

  return decodeRows(
    rows.map(({ sequence, recordedAt, ...stored }) => ({
      sequence,
      recordedAt,
      payload: parseEventPayload(stored).value,
    })),
  )
}
