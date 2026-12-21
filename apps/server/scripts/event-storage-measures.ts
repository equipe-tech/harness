import type { Database } from 'bun:sqlite'

import { separateOutputs } from './event-encoding.ts'
import type { StorageFormat } from './event-encoding.ts'
import {
  appendBatch,
  checkpoint,
  openStorage,
  replay,
  setupFormat,
  thread,
} from './event-storage.ts'
import type { StorageBatch } from './event-storage.ts'
import { processUsage } from './thread-history-measures.ts'

export const expectedRows = (batches: ReadonlyArray<StorageBatch>) =>
  batches.flatMap(({ events, recordedAt, first }) =>
    events.map((payload, index) => ({ payload, recordedAt, sequence: first + index })),
  )

type Expected = ReturnType<typeof expectedRows>

const writeHistory = async (
  path: string,
  format: StorageFormat,
  batches: ReadonlyArray<StorageBatch>,
) => {
  using db = openStorage(path, false)

  setupFormat(db, format)

  Bun.gc(true)

  const commitsUs: Array<number> = []
  const usage = processUsage()

  for (const batch of batches) {
    const start = Bun.nanoseconds()

    const receipts = await appendBatch(db, format, batch)

    commitsUs.push((Bun.nanoseconds() - start) / 1000)

    if (
      receipts.length !== batch.events.length ||
      receipts.some(
        (receipt, i) =>
          receipt.sequence !== batch.first + i || receipt.recordedAt !== batch.recordedAt,
      )
    ) {
      throw new Error('Invalid append receipts')
    }
  }

  const { cpuMs, wallMs } = usage()
  const walBytes = Bun.file(`${path}-wal`).size
  const start = performance.now()

  checkpoint(db)

  const checkpointMs = performance.now() - start

  return { commitsUs, cpuMs, wallMs, walBytes, checkpointMs, databaseBytes: Bun.file(path).size }
}

const verifyProjection = (db: Database) => {
  if (db.query<{ quick_check: string }, []>('PRAGMA quick_check').get()?.quick_check !== 'ok') {
    throw new Error('SQLite integrity check failed')
  }

  const state = db.query('SELECT * FROM thread_workspace_state WHERE thread_id = ?').values(thread)

  const searchable = db
    .query(
      `SELECT sequence, recorded_at, json_extract(payload, '$._tag'), json_extract(payload, '$.runId'),
      json_extract(payload, '$.inputId'), json_extract(payload, '$.text'),
      json_extract(payload, '$.item._tag'),
      CASE WHEN json_extract(payload, '$.item._tag') = 'AssistantText' THEN json_extract(payload, '$.item.text') END,
      json_extract(payload, '$.item.name'), json_extract(payload, '$.item.toolCallId'),
      json_extract(payload, '$.toolCallId'), json_extract(payload, '$.outcome._tag')
    FROM thread_events WHERE thread_id = ? ORDER BY sequence`,
    )
    .values(thread)

  return Bun.hash.xxHash64(JSON.stringify([state, searchable]))
}

const storedSize = (db: Database, format: StorageFormat) => {
  const column = format === 'outputs-zstd' ? 'output_zstd' : 'body'
  const output = separateOutputs(format) ? ` + coalesce(length(${column}), 0)` : ''

  const payloads =
    db
      .query<{ bytes: number }, []>(
        `SELECT sum(length(cast(payload AS BLOB))${output}) AS bytes FROM thread_events`,
      )
      .get()?.bytes ?? 0

  const blocks =
    format === 'inline-json' || separateOutputs(format)
      ? 0
      : (db
          .query<{ bytes: number }, []>('SELECT sum(length(body)) AS bytes FROM event_blocks')
          .get()?.bytes ?? 0)

  return { payloads, blocks }
}

const checkReplay = (db: Database, format: StorageFormat, expected: Expected) => {
  const start = performance.now()
  const rows = replay(db, format, 1, expected.length)
  const firstReadMs = performance.now() - start

  if (!Bun.deepEquals(rows, expected, true)) {
    throw new Error(`${format} changed event data on replay`)
  }

  return firstReadMs
}

const replayTimes = (
  db: Database,
  format: StorageFormat,
  expected: Expected,
  first: number,
  last: number,
  count: number,
) => {
  const wanted = expected.slice(first - 1, last)

  if (!Bun.deepEquals(replay(db, format, first, last), wanted, true)) {
    throw new Error(`${format} changed event data in a range`)
  }

  return Array.from({ length: count }, () => {
    const start = Bun.nanoseconds()
    const received = replay(db, format, first, last)
    const elapsed = Bun.nanoseconds() - start

    if (received.length !== wanted.length) {
      throw new Error('Incomplete replay')
    }

    return elapsed / 1000
  })
}

export const measureStorage = async (
  path: string,
  format: StorageFormat,
  batches: ReadonlyArray<StorageBatch>,
  expected: Expected,
) => {
  const write = await writeHistory(path, format, batches)

  const last = expected.length
  const middle = Math.floor(last / 2)

  const target =
    expected.find(
      ({ sequence, payload }) => sequence >= middle && payload._tag === 'ToolCallFinished',
    )?.sequence ?? Math.max(1, middle)

  Bun.gc(true)

  using db = openStorage(path, true)

  const firstReadMs = checkReplay(db, format, expected)
  const fullMs = replayTimes(db, format, expected, 1, last, 3).map((us) => us / 1000)
  const tailUs = replayTimes(db, format, expected, Math.max(1, last - 7), last, 24)
  const pointUs = replayTimes(db, format, expected, target, target, 48)

  return {
    ...write,
    ...storedSize(db, format),
    firstReadMs,
    fullMs,
    tailUs,
    pointUs,
    projection: verifyProjection(db),
  }
}
