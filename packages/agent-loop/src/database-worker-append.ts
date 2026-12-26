import type { Database } from 'bun:sqlite'

import { ThreadId } from '@harness/contracts/ids'
import { StoredThreadEventData, ThreadSequence } from '@harness/contracts/thread-event'
import { Schema } from 'effect'

import { changedWaitsSql } from './background-waits.ts'
import { coordinationAccessSql, coordinationBindings } from './coordination-append.ts'
import { serializeSqlError } from './database-protocol.ts'
import type { AppendGuard, AppendReceipt, AppendResult, AppendWrite } from './database-protocol.ts'
import { applyCell } from './database-worker-cell.ts'
import { insertOutput, linkOutput, packOutput } from './retained-output.ts'
import type { SavedRow } from './saved-thread-history.ts'
import { storeEventPayload } from './stored-tool-output.ts'

const maxSequenceSql =
  'SELECT COALESCE(MAX(sequence), 0) AS maxSeq FROM thread_events WHERE thread_id = ?'

const supersededSql =
  "SELECT 1 FROM thread_events WHERE thread_id = ? AND sequence > ? AND json_extract(payload, '$._tag') IN (SELECT value FROM json_each(?)) LIMIT 1"

const insertEventSql =
  'INSERT INTO thread_events (thread_id, sequence, payload, recorded_at, output_zstd) VALUES (?, ?, ?, ?, ?)'

const AppendBatch = Schema.Struct({
  threadId: ThreadId,
  recordedAt: Schema.Natural,
  events: Schema.Array(StoredThreadEventData),
})

const encodeAppendBatch = Schema.encodeUnknownSync(AppendBatch)
const encodeEvent = Schema.encodeUnknownSync(StoredThreadEventData)

const rejected = (error: unknown) => ({
  _tag: 'Rejected' as const,
  error: serializeSqlError(error, 'execute'),
})

const prepare = (write: AppendWrite) => {
  try {
    const encoded = encodeAppendBatch(write)
    const events = encoded.events.map(storeEventPayload)

    const retained = packOutput(write.events.at(-1), write.lastOutput)

    return { _tag: 'Ready' as const, encoded: { ...encoded, events }, write, retained }
  } catch (error) {
    return rejected(error)
  }
}

const insertBatch = (
  db: Database,
  { encoded, write, retained }: Extract<ReturnType<typeof prepare>, { _tag: 'Ready' }>,
): AppendResult => {
  const cell = write.cell && applyCell(db, write)

  const payloads =
    cell?._tag === 'Ended' ? [storeEventPayload(encodeEvent(cell.event))] : encoded.events

  const row = db.query<{ readonly maxSeq: number }, [string]>(maxSequenceSql).get(encoded.threadId)

  let next = row?.maxSeq ?? 0
  const insert = db.query(insertEventSql)
  const receipts: Array<AppendReceipt> = []
  const rows: Array<SavedRow> = []

  for (const { payload, output } of payloads) {
    next += 1

    insert.run(encoded.threadId, next, payload, encoded.recordedAt, output)

    const receipt = { sequence: ThreadSequence.make(next), recordedAt: encoded.recordedAt }

    receipts.push(cell ? { ...receipt, cell } : receipt)

    if (write.returnRows) {
      rows.push({ ...receipt, payload, output_zstd: output })
    }
  }

  if (retained) {
    const { key, size, body, checksum, receipt, partial } = retained

    db.query(insertOutput).run(encoded.threadId, key, size, body, checksum)

    db.query(linkOutput).run(encoded.threadId, next, key, receipt, partial)
  }

  return { _tag: 'Committed', receipts, rows }
}

const superseded = (db: Database, guard: AppendGuard) => {
  if ('coordination' in guard) {
    return !db.query(coordinationAccessSql).get(...coordinationBindings(guard))
  }

  return 'waits' in guard
    ? db.query(changedWaitsSql).get(JSON.stringify(guard.waits), guard.threadId) !== null
    : db.query(supersededSql).get(guard.threadId, guard.after, JSON.stringify(guard.tags)) !== null
}

const guardedInsert = (
  db: Database,
  member: Extract<ReturnType<typeof prepare>, { _tag: 'Ready' }>,
): AppendResult => {
  const guard = member.write.unless

  return guard && superseded(db, guard) ? { _tag: 'Superseded' } : insertBatch(db, member)
}

const saveMember = (db: Database, member: ReturnType<typeof prepare>, shared: boolean) => {
  if (member._tag === 'Rejected') {
    return member
  }

  if (!shared) {
    return guardedInsert(db, member)
  }

  db.query('SAVEPOINT append_thread').run()

  let result: AppendResult

  try {
    result = guardedInsert(db, member)
  } catch (error) {
    if (!db.inTransaction) {
      throw error
    }

    db.query('ROLLBACK TO append_thread').run()

    result = rejected(error)
  }

  db.query('RELEASE append_thread').run()

  return result
}

export const appendEvents = async (
  db: Database,
  group: ReadonlyArray<AppendWrite>,
  begin: (db: Database) => Promise<void>,
): Promise<ReadonlyArray<AppendResult>> => {
  const members = group.map(prepare)

  if (members.every((member) => member._tag === 'Rejected')) {
    return members
  }

  await begin(db)

  try {
    const results = members.map((member) => saveMember(db, member, members.length > 1))

    db.query('COMMIT').run()

    return results
  } catch (error) {
    if (db.inTransaction) {
      db.run('ROLLBACK')
    }

    throw error
  }
}
