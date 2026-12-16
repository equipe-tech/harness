import { constants, Database } from 'bun:sqlite'
import type { SQLQueryBindings } from 'bun:sqlite'

import { ThreadId } from '@harness/contracts/ids'
import { StoredThreadEventData, ThreadSequence } from '@harness/contracts/thread-event'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Schema } from 'effect'

import { projectionIntervalMs, serializeSqlError } from './database-protocol.ts'
import type {
  AppendReceipt,
  SerializedSqlError,
  WorkerInbound,
  WorkerInit,
  WorkerRequest,
  WorkerResponse,
  WorkspaceSnapshotData,
} from './database-protocol.ts'
import {
  makeWorkerQueryCache,
  readTaskProgressWorker,
  readWorkspaceCheckpoint,
  readWorkspaceSnapshotWorker,
} from './database-worker-queries.ts'
import { makeProjectionProbe } from './projection-probe.ts'
import { makeProjectionVersion } from './projection-revisions.ts'

declare const self: Worker

const writerBusyTimeoutMs = 5000
const readerBusyTimeoutMs = 250

const isBusyError = (cause: unknown): boolean => {
  if (typeof cause !== 'object' || cause === null) {
    return false
  }

  const code = 'code' in cause ? cause.code : undefined

  if (
    typeof code === 'string' &&
    (code.startsWith('SQLITE_BUSY') || code.startsWith('SQLITE_LOCKED'))
  ) {
    return true
  }

  const errno = 'errno' in cause ? cause.errno : undefined

  return typeof errno === 'number' && ((errno & 0xff) === 5 || (errno & 0xff) === 6)
}

const pause = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms)
  })

const enableWal = async (db: Database, busyTimeoutMs: number) => {
  const deadline = performance.now() + busyTimeoutMs

  while (true) {
    const remaining = Math.max(0, Math.round(deadline - performance.now()))

    db.run(`PRAGMA busy_timeout = ${remaining}`)

    try {
      db.run('PRAGMA journal_mode = WAL')

      break
    } catch (error) {
      if (!isBusyError(error) || performance.now() >= deadline) {
        throw error
      }

      await pause(10)
    }
  }

  db.run(`PRAGMA busy_timeout = ${busyTimeoutMs}`)
}

const createConnection = ({ filename, readonly }: WorkerInit): Database => {
  if (filename.startsWith('file:')) {
    const flags =
      constants.SQLITE_OPEN_URI |
      (readonly
        ? constants.SQLITE_OPEN_READONLY
        : constants.SQLITE_OPEN_READWRITE | constants.SQLITE_OPEN_CREATE)

    return new Database(filename, flags)
  }

  return new Database(filename, {
    readonly,
    readwrite: !readonly,
    create: !readonly,
  })
}

const openDatabase = async (init: WorkerInit): Promise<Database> => {
  const busyTimeoutMs = init.readonly ? readerBusyTimeoutMs : writerBusyTimeoutMs
  const db = createConnection(init)

  try {
    db.run(`PRAGMA busy_timeout = ${busyTimeoutMs}`)

    if (!init.readonly) {
      await enableWal(db, busyTimeoutMs)
    }

    db.run('PRAGMA cache_size = -65536')

    db.run('PRAGMA mmap_size = 268435456')

    db.run('PRAGMA temp_store = MEMORY')

    return db
  } catch (error) {
    db.close()

    throw error
  }
}

const beginImmediate = async (db: Database, busyTimeoutMs: number) => {
  const deadline = performance.now() + busyTimeoutMs
  let attempt = 0

  db.run('PRAGMA busy_timeout = 0')

  try {
    while (true) {
      try {
        db.run('BEGIN IMMEDIATE')

        return
      } catch (error) {
        if (!isBusyError(error) || performance.now() >= deadline) {
          throw error
        }

        const delayMs = attempt < 8 ? 1 : Math.min(2 ** (attempt - 7), 16)

        attempt += 1

        await pause(delayMs)
      }
    }
  } finally {
    db.run(`PRAGMA busy_timeout = ${busyTimeoutMs}`)
  }
}

const toSqlBinding = (value: unknown): SQLQueryBindings => {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'bigint' ||
    typeof value === 'boolean'
  ) {
    return value
  }

  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
  }

  return value === undefined ? null : String(value)
}

const toSqlBindings = (params: ReadonlyArray<unknown>): Array<SQLQueryBindings> =>
  params.map(toSqlBinding)

const executeRows = async (
  db: Database,
  readonly: boolean,
  text: string,
  params: ReadonlyArray<unknown>,
  safeIntegers: boolean,
): Promise<ReadonlyArray<object>> => {
  if (!readonly && params.length === 0 && text.trim() === 'BEGIN IMMEDIATE') {
    await beginImmediate(db, writerBusyTimeoutMs)

    return []
  }

  const statement = db.query<object, Array<SQLQueryBindings>>(text)

  statement.safeIntegers(safeIntegers)

  return statement.all(...toSqlBindings(params))
}

const executeValues = async (
  db: Database,
  readonly: boolean,
  text: string,
  params: ReadonlyArray<unknown>,
  safeIntegers: boolean,
): Promise<ReadonlyArray<ReadonlyArray<unknown>>> => {
  if (!readonly && params.length === 0 && text.trim() === 'BEGIN IMMEDIATE') {
    await beginImmediate(db, writerBusyTimeoutMs)

    return []
  }

  const statement = db.query<object, Array<SQLQueryBindings>>(text)

  statement.safeIntegers(safeIntegers)

  return statement.values(...toSqlBindings(params))
}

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

const appendEvents = async (
  db: Database,
  threadId: string,
  events: ReadonlyArray<ThreadEventData>,
  recordedAt: number,
): Promise<ReadonlyArray<AppendReceipt>> => {
  const encoded = encodeAppendBatch({ threadId, recordedAt, events })

  await beginImmediate(db, writerBusyTimeoutMs)

  try {
    const row = db
      .query<{ readonly maxSeq: number }, [string]>(maxSequenceSql)
      .get(encoded.threadId)

    let next = row?.maxSeq ?? 0
    const insert = db.query(insertEventSql)
    const receipts: Array<AppendReceipt> = []

    for (const payload of encoded.events) {
      next += 1

      insert.run(encoded.threadId, next, payload, encoded.recordedAt)

      receipts.push({ sequence: ThreadSequence.make(next), recordedAt: encoded.recordedAt })
    }

    db.run('COMMIT')

    return receipts
  } catch (error) {
    if (db.inTransaction) {
      db.run('ROLLBACK')
    }

    throw error
  }
}

let activeInit: WorkerInit | null = null
let activeDb: Database | null = null
let openError: SerializedSqlError | null = null
const queryCache = makeWorkerQueryCache()
let projectionVersion: ReturnType<typeof makeProjectionVersion>

const withinProjectionBudget = (
  result:
    | Pick<Extract<WorkerResponse, { _tag: 'WorkspaceSnapshot' }>, '_tag' | 'value'>
    | Pick<Extract<WorkerResponse, { _tag: 'TaskProgress' }>, '_tag' | 'value'>,
) => {
  if (!result.value) {
    return false
  }

  let remaining = result._tag === 'WorkspaceSnapshot' ? 8 * 1024 * 1024 : 1024 * 1024

  const groups =
    result._tag === 'WorkspaceSnapshot' ? [result.value.rows, result.value.starts] : [result.value]

  for (const group of groups) {
    remaining -= 256 * group.length

    for (const row of group) {
      for (const value of Object.values(row)) {
        if (typeof value === 'string') {
          remaining -= 2 * value.length
        } else if (ArrayBuffer.isView(value)) {
          remaining -= value.byteLength
        }
      }

      if (remaining < 0) {
        return false
      }
    }
  }

  return true
}

const workspaceResponse = (
  id: number,
  value: WorkspaceSnapshotData | null,
  stamp: string | null,
  revision: string | undefined,
): WorkerResponse => ({
  id,
  _tag: 'WorkspaceSnapshot',
  stamp,
  value: stamp && revision && value?.checkpoint ? { ...value, revision } : value,
})

const readProjection = (
  db: Database,
  request: Extract<WorkerRequest, { readonly _tag: 'WorkspaceSnapshot' | 'TaskProgress' }>,
): WorkerResponse => {
  const { id } = request

  if (request._tag === 'TaskProgress' && request.threads !== null) {
    return {
      id,
      _tag: 'TaskProgress',
      stamp: null,
      value: readTaskProgressWorker(db, queryCache, request.threads),
    }
  }

  const projection = request._tag === 'WorkspaceSnapshot' ? 'workspace' : 'tasks'
  const { stamp, revision } = projectionVersion.current(projection)

  if (request.stamp === stamp) {
    return { id, _tag: 'Unchanged' }
  }

  const result =
    request._tag === 'WorkspaceSnapshot'
      ? { _tag: request._tag, value: readWorkspaceSnapshotWorker(db, queryCache) }
      : { _tag: request._tag, value: readTaskProgressWorker(db, queryCache, null) }

  const reusable =
    withinProjectionBudget(result) && projectionVersion.current(projection).stamp === stamp
      ? stamp
      : null

  return result._tag === 'WorkspaceSnapshot'
    ? workspaceResponse(id, result.value, reusable, revision)
    : { ...result, id, stamp: reusable }
}

const dispatchRequest = async (request: WorkerRequest): Promise<WorkerResponse> => {
  if (openError !== null) {
    return { id: request.id, _tag: 'Error', error: openError }
  }

  if (activeDb === null || activeInit === null) {
    return {
      id: request.id,
      _tag: 'Error',
      error: serializeSqlError('Database worker not initialized', 'connect'),
    }
  }

  switch (request._tag) {
    case 'Query':
      return {
        id: request.id,
        _tag: 'Query',
        value: await executeRows(
          activeDb,
          activeInit.readonly,
          request.text,
          request.params,
          request.safeIntegers,
        ),
      }
    case 'Values':
      return {
        id: request.id,
        _tag: 'Values',
        value: await executeValues(
          activeDb,
          activeInit.readonly,
          request.text,
          request.params,
          request.safeIntegers,
        ),
      }
    case 'TaskProgress':
    case 'WorkspaceSnapshot':
      return readProjection(activeDb, request)
    case 'Append':
      return {
        id: request.id,
        _tag: 'Append',
        value: await appendEvents(activeDb, request.threadId, request.events, request.recordedAt),
      }
  }
}

let monitoring: ReturnType<typeof setInterval> | undefined

const handleInbound = async (message: WorkerInbound) => {
  if (message._tag === 'Init') {
    activeInit = message

    try {
      activeDb = await openDatabase(message)

      projectionVersion = makeProjectionVersion(activeDb, (db) =>
        readWorkspaceCheckpoint(db, queryCache),
      )
    } catch (error) {
      openError = serializeSqlError(error, 'connect')
    }

    return
  }

  if (message._tag === 'Monitor') {
    clearInterval(monitoring)

    if (message.enabled && activeInit?.readonly && activeDb) {
      const probe = makeProjectionProbe(activeDb, projectionVersion, (notice) =>
        self.postMessage(notice),
      )

      monitoring = setInterval(probe, projectionIntervalMs)
    }

    return
  }

  try {
    self.postMessage(await dispatchRequest(message))
  } catch (error) {
    const reply: WorkerResponse = {
      id: message.id,
      _tag: 'Error',
      error: serializeSqlError(error, 'execute'),
    }

    self.postMessage(reply)
  }
}

let queue = Promise.resolve()

self.addEventListener('message', (event: MessageEvent<WorkerInbound>) => {
  queue = queue.then(() => handleInbound(event.data))
})
