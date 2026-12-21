import type { Database } from 'bun:sqlite'

import { ThreadId } from '@harness/contracts/ids'
import { StoredThreadEventData, ThreadSequence } from '@harness/contracts/thread-event'
import { Schema } from 'effect'

import { serializeSqlError } from './database-protocol.ts'
import type { AppendReceipt, AppendResult, AppendWrite } from './database-protocol.ts'

const maxSequenceSql =
  'SELECT COALESCE(MAX(sequence), 0) AS maxSeq FROM thread_events WHERE thread_id = ?'

const insertEventSql =
  'INSERT INTO thread_events (thread_id, sequence, payload, recorded_at) VALUES (?, ?, ?, ?)'

const AppendBatch = Schema.Struct({
  threadId: ThreadId,
  recordedAt: Schema.Natural,
  events: Schema.Array(Schema.fromJsonString(StoredThreadEventData)),
})

const encodeAppendBatch = Schema.encodeUnknownSync(AppendBatch)

const rejected = (error: unknown) => ({
  _tag: 'Rejected' as const,
  error: serializeSqlError(error, 'execute'),
})

const prepare = (write: AppendWrite) => {
  try {
    return { _tag: 'Ready' as const, encoded: encodeAppendBatch(write) }
  } catch (error) {
    return rejected(error)
  }
}

const insertBatch = (db: Database, encoded: typeof AppendBatch.Encoded): AppendResult => {
  const row = db.query<{ readonly maxSeq: number }, [string]>(maxSequenceSql).get(encoded.threadId)

  let next = row?.maxSeq ?? 0
  const insert = db.query(insertEventSql)
  const receipts: Array<AppendReceipt> = []

  for (const payload of encoded.events) {
    next += 1

    insert.run(encoded.threadId, next, payload, encoded.recordedAt)

    receipts.push({ sequence: ThreadSequence.make(next), recordedAt: encoded.recordedAt })
  }

  return { _tag: 'Committed', receipts }
}

const saveMember = (db: Database, member: ReturnType<typeof prepare>, shared: boolean) => {
  if (member._tag === 'Rejected') {
    return member
  }

  if (!shared) {
    return insertBatch(db, member.encoded)
  }

  db.query('SAVEPOINT append_thread').run()

  let result: AppendResult

  try {
    result = insertBatch(db, member.encoded)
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
