import type { Database } from 'bun:sqlite'

import { ThreadId } from '@harness/contracts/ids'
import { ThreadEventData, ThreadSequence } from '@harness/contracts/thread-event'
import { Schema } from 'effect'

import { activeRunSql } from './active-run-query.ts'
import { residentCharacters, serializeSqlError } from './database-protocol.ts'
import type {
  AppendReceipt,
  AppendResult,
  AppendWrite,
  CellReceipt,
  StagedWrite,
} from './database-protocol.ts'
import { readSchemaVersion } from './database-schema-version.ts'
import { applyCell } from './database-worker-cell.ts'
import { insertOutput, linkOutput, packOutput } from './retained-output.ts'
import { storeEventPayload } from './stored-tool-output.ts'

const maxSequenceSql =
  'SELECT COALESCE(MAX(sequence), 0) AS maxSeq FROM thread_events WHERE thread_id = ?'

const insertEventSql =
  'INSERT INTO thread_events (thread_id, sequence, payload, recorded_at, output_zstd) VALUES (?, ?, ?, ?, ?)'

const retainedBodySql = 'SELECT 1 FROM thread_tool_outputs WHERE thread_id = ? AND digest = ?'

const AppendBatch = Schema.Struct({
  threadId: ThreadId,
  recordedAt: Schema.Natural,
  events: Schema.Array(ThreadEventData),
})

const decodeAppendBatch = Schema.decodeUnknownSync(AppendBatch)
const decodeEvent = Schema.decodeUnknownSync(ThreadEventData)

const rejected = (error: unknown) => ({
  _tag: 'Rejected' as const,
  error: serializeSqlError(error, 'execute'),
})

const prepareEvent = (event: ThreadEventData) => {
  const stored = storeEventPayload(event)
  const characters = stored.output ? stored.characters : stored.payload.length

  return { stored, event, characters }
}

const residentEvents = (events: ReadonlyArray<ReturnType<typeof prepareEvent>>) =>
  events.reduce((sum, entry) => sum + entry.characters, 0) <= residentCharacters
    ? events.map(({ event, characters }) => ({ event, characters }))
    : undefined

const decodeTimes = Schema.decodeUnknownSync(Schema.Array(Schema.Natural))

const prepareStaged = (write: AppendWrite, staged: StagedWrite) => {
  if (
    typeof staged.recorded === 'number'
      ? !Number.isSafeInteger(staged.recorded) || staged.recorded < 0
      : decodeTimes(staged.recorded).length !== write.events.length
  ) {
    throw new Error('Missing event timestamps.')
  }

  if (
    staged.conditionalFrom !== undefined &&
    (!Number.isSafeInteger(staged.conditionalFrom) ||
      staged.conditionalFrom < 0 ||
      staged.conditionalFrom >= write.events.length)
  ) {
    throw new Error('Invalid conditional suffix.')
  }

  return (
    staged.outputs?.map(({ index, output }) => ({
      index,
      packed: packOutput(write.events[index], output),
    })) ?? []
  )
}

const prepare = (write: AppendWrite) => {
  try {
    const encoded = decodeAppendBatch(write)
    const events = encoded.events.map(prepareEvent)

    const retained = packOutput(write.events.at(-1), write.lastOutput)

    const outputs = write.staged ? prepareStaged(write, write.staged) : []

    return { _tag: 'Ready' as const, encoded: { ...encoded, events }, write, retained, outputs }
  } catch (error) {
    return rejected(error)
  }
}

const insertPayloads = (
  db: Database,
  threadId: string,
  recordedAt: number,
  payloads: ReadonlyArray<ReturnType<typeof prepareEvent>>,
) => {
  const row = db.query<{ readonly maxSeq: number }, [string]>(maxSequenceSql).get(threadId)
  const first = (row?.maxSeq ?? 0) + 1
  const insert = db.query(insertEventSql)

  for (const [index, { stored }] of payloads.entries()) {
    const inserted = insert.run(threadId, first + index, stored.payload, recordedAt, stored.output)

    if (inserted.changes !== 1) {
      throw new Error('Thread event was not inserted.')
    }
  }

  return first
}

const committed = (
  first: number,
  recordedAt: number,
  payloads: ReadonlyArray<ReturnType<typeof prepareEvent>>,
  cell?: CellReceipt,
): AppendResult => {
  const receipts = payloads.map((_, index): AppendReceipt => {
    const sequence = ThreadSequence.make(first + index)

    return cell ? { sequence, recordedAt, cell } : { sequence, recordedAt }
  })

  return { _tag: 'Committed', receipts, additions: residentEvents(payloads) }
}

const retainOutput = (
  db: Database,
  threadId: string,
  sequence: number,
  retained: ReturnType<typeof packOutput>,
  verify = true,
) => {
  if (!retained) {
    return
  }

  const { key, size, body, checksum, receipt, partial } = retained
  const stored = db.query(insertOutput).run(threadId, key, size, body, checksum)

  if (verify && !stored.changes && !db.query(retainedBodySql).get(threadId, key)) {
    throw new Error('Retained output was not stored.')
  }

  const linked = db.query(linkOutput).run(threadId, sequence, key, receipt, partial)

  if (verify && linked.changes !== 1) {
    throw new Error('Retained output was not linked.')
  }
}

type Cursor = Pick<StagedWrite, 'after' | 'schema' | 'revision'>

const cursorSql = `SELECT
  COALESCE((SELECT MAX(sequence) FROM thread_events WHERE thread_id = ?), 0) AS "after",
  COALESCE((SELECT revision FROM thread_history_revisions WHERE thread_id = ?), 0) AS revision`

type Payload = ReturnType<typeof prepareEvent>

type PlannedPayload = { readonly prepared: Payload; readonly cell?: CellReceipt }

const stagedPayload = (
  db: Database,
  threadId: typeof ThreadId.Type,
  payload: Payload,
  command: NonNullable<StagedWrite['cells']>[number] | undefined,
): PlannedPayload => {
  if (!command) {
    return { prepared: payload }
  }

  const cell = applyCell(db, { threadId, events: [payload.event], cell: command.cell })

  if (cell._tag === 'Started') {
    return { prepared: payload, cell }
  }

  return cell.event.status === 'Completed'
    ? { prepared: payload }
    : { prepared: prepareEvent(decodeEvent(cell.event)), cell }
}

const sameCursor = (a: Cursor, b: Cursor) =>
  a.after === b.after && a.schema === b.schema && a.revision === b.revision

const insertStagedRows = (
  db: Database,
  threadId: typeof ThreadId.Type,
  events: ReadonlyArray<Payload>,
  staged: StagedWrite,
  after: number,
) => {
  const insert = db.query(insertEventSql)
  const changes: Array<{ index: number; cell: CellReceipt }> = []
  const sizes: Array<number> = []
  let nextCell = 0

  for (const [index, payload] of events.entries()) {
    const sequence = ThreadSequence.make(after + index + 1)

    const recordedAt =
      typeof staged.recorded === 'number' ? staged.recorded : staged.recorded[index]

    const command = staged.cells?.[nextCell]
    const matched = command?.index === index

    if (matched) {
      nextCell++
    }

    const {
      prepared: { stored, characters },
      cell,
    } = stagedPayload(db, threadId, payload, matched ? command : undefined)

    if (
      recordedAt === undefined ||
      insert.run(threadId, sequence, stored.payload, recordedAt, stored.output).changes !== 1
    ) {
      throw new Error('Thread event was not inserted.')
    }

    if (cell) {
      changes.push({ index, cell })
    }

    sizes.push(characters)
  }

  return { changes, sizes }
}

const insertStaged = (
  db: Database,
  { encoded, outputs }: Extract<Prepared, { _tag: 'Ready' }>,
  staged: StagedWrite,
  active: boolean,
): AppendResult => {
  const { threadId } = encoded
  const events = active ? encoded.events : []

  const cursor = db
    .query<Omit<Cursor, 'schema'>, [string, string]>(cursorSql)
    .get(threadId, threadId)

  if (!cursor) {
    throw new Error('Missing thread cursor.')
  }

  const moved = !sameCursor({ ...cursor, schema: readSchemaVersion(db) }, staged)

  const kept =
    moved && staged.conditionalFrom !== undefined ? events.slice(0, staged.conditionalFrom) : events

  const { changes, sizes } = insertStagedRows(db, threadId, kept, staged, cursor.after)

  for (const { index, packed } of outputs) {
    if (index < kept.length) {
      retainOutput(db, threadId, cursor.after + 1 + index, packed)
    }
  }

  const emptyValues =
    staged.checkValues === true &&
    !db.query('SELECT 1 FROM thread_cell_values WHERE thread_id = ?').get(threadId)

  return {
    _tag: 'Committed',
    receipts: sizes,
    staged: { changes, after: cursor.after, moved, emptyValues },
  }
}

const insertBatch = (db: Database, member: Extract<Prepared, { _tag: 'Ready' }>): AppendResult => {
  const { encoded, write, retained } = member

  const active =
    write.ifActive === undefined ||
    db.query(activeRunSql).get(encoded.threadId, write.ifActive) !== null

  if (write.staged) {
    return insertStaged(db, member, write.staged, active)
  }

  if (!active) {
    return { _tag: 'Committed', receipts: [] }
  }

  const cell = write.cell && applyCell(db, write)

  const payloads = cell?._tag === 'Ended' ? [prepareEvent(decodeEvent(cell.event))] : encoded.events

  const { threadId, recordedAt } = encoded
  const first = insertPayloads(db, threadId, recordedAt, payloads)

  retainOutput(db, threadId, first + payloads.length - 1, retained, write.ifActive !== undefined)

  return committed(first, recordedAt, payloads, cell)
}

const saveMember = (db: Database, member: ReturnType<typeof prepare>, shared: boolean) => {
  if (member._tag === 'Rejected') {
    return member
  }

  if (!shared) {
    return insertBatch(db, member)
  }

  db.query('SAVEPOINT append_thread').run()

  let result: AppendResult

  try {
    result = insertBatch(db, member)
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

type Prepared = ReturnType<typeof prepare>

type AppendResults = {
  readonly value: ReadonlyArray<AppendResult>
}

type DirectResults = {
  readonly value: ReadonlyArray<Exclude<AppendResult, { readonly staged: object }>>
}

export async function appendEvents(
  db: Database,
  group: ReadonlyArray<AppendWrite & { readonly staged?: never }>,
  begin: (db: Database) => Promise<void>,
  checkpoint?: { readonly admit: () => void },
): Promise<DirectResults>
export async function appendEvents(
  db: Database,
  group: ReadonlyArray<AppendWrite>,
  begin: (db: Database) => Promise<void>,
  checkpoint?: { readonly admit: () => void },
): Promise<AppendResults>
export async function appendEvents(
  db: Database,
  group: ReadonlyArray<AppendWrite>,
  begin: (db: Database) => Promise<void>,
  checkpoint?: { readonly admit: () => void },
): Promise<AppendResults> {
  const members = group.map(prepare)

  if (members.every((member) => member._tag === 'Rejected')) {
    return { value: members }
  }

  checkpoint?.admit()

  await begin(db)

  try {
    const results = members.map((member) => saveMember(db, member, members.length > 1))

    db.query('COMMIT').run()

    return { value: results }
  } catch (error) {
    if (db.inTransaction) {
      db.run('ROLLBACK')
    }

    throw error
  }
}
