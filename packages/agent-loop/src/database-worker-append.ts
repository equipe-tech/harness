import type { Database } from 'bun:sqlite'

import { ThreadId } from '@harness/contracts/ids'
import { StoredThreadEventData, ThreadSequence } from '@harness/contracts/thread-event'
import { Predicate, Schema } from 'effect'

import {
  changedWaitsSql,
  roomWakeRefundSql,
  roomWatchClaimSql,
  roomWatchRefundSql,
} from './background-waits.ts'
import { serializeSqlError } from './database-protocol.ts'
import type {
  AppendGuard,
  AppendReceipt,
  AppendResult,
  AppendWrite,
  CommittedRow,
} from './database-protocol.ts'
import { applyCell } from './database-worker-cell.ts'
import { coordinationAppend } from './participant-delivery.ts'
import { insertOutput, linkOutput, packOutput } from './retained-output.ts'
import { roomDeliveryBindings, roomDeliverySql } from './room-deliveries.ts'
import type { SavedRow } from './saved-thread-history.ts'
import { storeEventPayload } from './stored-tool-output.ts'
import { roomGuardBindings, roomGuardSql } from './unread-room-posts.ts'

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

const isPlainObject = (value: unknown): value is object => {
  if (!Predicate.isObject(value) || Array.isArray(value)) {
    return false
  }

  const prototype: unknown = Object.getPrototypeOf(value)

  return prototype === Object.prototype || prototype === null
}

const isCanonicalObject = (source: unknown, encoded: unknown): boolean => {
  if (!isPlainObject(source) || !isPlainObject(encoded)) {
    return false
  }

  const entries = Object.entries(source)

  if (entries.length !== Object.keys(encoded).length) {
    return false
  }

  return entries.every(
    ([key, value]) =>
      Object.hasOwn(encoded, key) &&
      isCanonicalEqual(value, Object.getOwnPropertyDescriptor(encoded, key)?.value),
  )
}

const isCanonicalArray = (source: ReadonlyArray<unknown>, encoded: unknown): boolean =>
  Array.isArray(encoded) &&
  source.length === encoded.length &&
  source.every((item, index) => isCanonicalEqual(item, encoded[index]))

const isCanonicalEqual = (source: unknown, encoded: unknown): boolean => {
  if (source === undefined) {
    return false
  }

  if (typeof source === 'number') {
    return Object.is(source, encoded) && !Object.is(source, -0)
  }

  if (Array.isArray(source)) {
    return isCanonicalArray(source, encoded)
  }

  if (typeof source === 'object' && source !== null) {
    return isCanonicalObject(source, encoded)
  }

  return source === encoded
}

const resolveBatchPayloads = (
  cell: ReturnType<typeof applyCell> | undefined,
  encoded: Extract<ReturnType<typeof prepare>, { _tag: 'Ready' }>['encoded'],
) => {
  if (cell?._tag !== 'Ended') {
    return { canonical: encoded.canonical, payloads: encoded.events }
  }

  const ended = encodeEvent(cell.event)

  return { canonical: [ended], payloads: [storeEventPayload(ended)] }
}

const prepare = (write: AppendWrite) => {
  try {
    const encoded = encodeAppendBatch(write)
    const events = encoded.events.map(storeEventPayload)

    const retained = write.lastOutput && packOutput(write.events.at(-1), write.lastOutput)

    return {
      _tag: 'Ready' as const,
      encoded: { ...encoded, canonical: encoded.events, events },
      write,
      retained,
    }
  } catch (error) {
    return rejected(error)
  }
}

const settleRows = (
  write: AppendWrite,
  cell: ReturnType<typeof applyCell> | undefined,
  canonical: ReadonlyArray<typeof StoredThreadEventData.Encoded>,
  payloads: ReadonlyArray<ReturnType<typeof storeEventPayload>>,
  receipts: ReadonlyArray<AppendReceipt>,
) => {
  if (!write.returnRows) {
    return { rows: [] }
  }

  const sources = cell?._tag === 'Ended' ? [cell.event] : write.events

  if (
    sources.length === canonical.length &&
    canonical.every((encoded, index) => isCanonicalEqual(sources[index], encoded))
  ) {
    return {
      committed: payloads.map(({ characters, output }): CommittedRow => ({
        characters,
        ...(output !== null && { output_zstd: output }),
      })),
    }
  }

  const rows: Array<SavedRow> = []

  for (const [index, receipt] of receipts.entries()) {
    const entry = payloads[index]

    if (entry !== undefined) {
      rows.push({
        sequence: receipt.sequence,
        recordedAt: receipt.recordedAt,
        payload: entry.payload,
        output_zstd: entry.output,
      })
    }
  }

  return { rows }
}

const insertBatch = (
  db: Database,
  { encoded, write, retained }: Extract<ReturnType<typeof prepare>, { _tag: 'Ready' }>,
): AppendResult => {
  const cell = write.cell && applyCell(db, write)
  const { canonical, payloads } = resolveBatchPayloads(cell, encoded)

  const row = db.query<{ readonly maxSeq: number }, [string]>(maxSequenceSql).get(encoded.threadId)

  let next = row?.maxSeq ?? 0
  const insert = db.query(insertEventSql)
  const receipts: Array<AppendReceipt> = []

  for (const { payload, output } of payloads) {
    next += 1

    insert.run(encoded.threadId, next, payload, encoded.recordedAt, output)

    const receipt = { sequence: ThreadSequence.make(next), recordedAt: encoded.recordedAt }

    receipts.push(cell ? { ...receipt, cell } : receipt)
  }

  if (retained) {
    const { key, size, body, checksum, receipt, partial } = retained

    db.query(insertOutput).run(encoded.threadId, key, size, body, checksum)

    db.query(linkOutput).run(encoded.threadId, next, key, receipt, partial)
  }

  return { _tag: 'Committed', receipts, ...settleRows(write, cell, canonical, payloads, receipts) }
}

const roomWatchChanged = (db: Database, thread: ThreadId, id: number) => {
  if (db.query(roomWatchClaimSql).get(thread, id)) {
    return false
  }

  if (db.query(roomWatchRefundSql).get(thread, id)) {
    db.query(roomWakeRefundSql).run(thread, id)
  }

  return true
}

const superseded = (db: Database, destination: ThreadId, guard: AppendGuard) => {
  if ('conversation' in guard || 'coordination' in guard) {
    const { query, bindings } = coordinationAppend(destination, guard)

    return !db.query(query).get(...bindings)
  }

  if ('room' in guard) {
    return 'inputId' in guard.room
      ? !db.query(roomDeliverySql).get(...roomDeliveryBindings(guard.room))
      : !db.query(roomGuardSql).get(...roomGuardBindings(guard.room))
  }

  if ('roomWatch' in guard) {
    return roomWatchChanged(db, guard.threadId, guard.roomWatch)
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

  return guard && superseded(db, member.write.threadId, guard)
    ? { _tag: 'Superseded' }
    : insertBatch(db, member)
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
