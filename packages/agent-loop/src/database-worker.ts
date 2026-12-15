import { constants, Database } from 'bun:sqlite'
import type { SQLQueryBindings } from 'bun:sqlite'

import { ThreadSequence } from '@harness/contracts/thread-event'
import type { ThreadEventData } from '@harness/contracts/thread-event'

import { serializeSqlError } from './database-protocol.ts'
import type {
  AppendReceipt,
  SerializedSqlError,
  WorkerInbound,
  WorkerInit,
  WorkerRequest,
  WorkerResponse,
} from './database-protocol.ts'
import {
  makeWorkerQueryCache,
  readTaskProgressWorker,
  readWorkspaceSnapshotWorker,
} from './database-worker-queries.ts'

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

const createConnection = ({ filename, readonly }: WorkerInit, safeIntegers: boolean): Database => {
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
    safeIntegers,
  })
}

const openDatabase = async (init: WorkerInit, safeIntegers: boolean): Promise<Database> => {
  const busyTimeoutMs = init.readonly ? readerBusyTimeoutMs : writerBusyTimeoutMs
  const db = createConnection(init, safeIntegers)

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
): Promise<ReadonlyArray<object>> => {
  if (!readonly && params.length === 0 && text.trim() === 'BEGIN IMMEDIATE') {
    await beginImmediate(db, writerBusyTimeoutMs)

    return []
  }

  const statement = db.query<object, Array<SQLQueryBindings>>(text)

  return statement.all(...toSqlBindings(params))
}

const executeValues = async (
  db: Database,
  readonly: boolean,
  text: string,
  params: ReadonlyArray<unknown>,
): Promise<ReadonlyArray<ReadonlyArray<unknown>>> => {
  if (!readonly && params.length === 0 && text.trim() === 'BEGIN IMMEDIATE') {
    await beginImmediate(db, writerBusyTimeoutMs)

    return []
  }

  const statement = db.query<object, Array<SQLQueryBindings>>(text)

  return statement.values(...toSqlBindings(params))
}

const maxSequenceSql =
  'SELECT COALESCE(MAX(sequence), 0) AS maxSeq FROM thread_events WHERE thread_id = ?'

const insertEventSql =
  'INSERT INTO thread_events (thread_id, sequence, payload, recorded_at) VALUES (?, ?, ?, ?)'

const appendEvents = async (
  db: Database,
  threadId: string,
  events: ReadonlyArray<ThreadEventData>,
  recordedAt: number,
): Promise<ReadonlyArray<AppendReceipt>> => {
  await beginImmediate(db, writerBusyTimeoutMs)

  try {
    const row = db.query<{ readonly maxSeq: number }, [string]>(maxSequenceSql).get(threadId)
    let next = row?.maxSeq ?? 0
    const insert = db.query(insertEventSql)
    const receipts: Array<AppendReceipt> = []

    for (const event of events) {
      next += 1

      insert.run(threadId, next, JSON.stringify(event), recordedAt)

      receipts.push({ sequence: ThreadSequence.make(next), recordedAt })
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
let safeIntegersDb: Database | null = null
let openError: SerializedSqlError | null = null
const queryCache = makeWorkerQueryCache()

const connectionFor = async (safeIntegers: boolean): Promise<Database> => {
  if (!safeIntegers || activeInit === null) {
    if (activeDb === null) {
      throw new Error('Database worker not initialized')
    }

    return activeDb
  }

  if (safeIntegersDb === null) {
    safeIntegersDb = await openDatabase(activeInit, true)
  }

  return safeIntegersDb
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
    case 'Query': {
      const db = await connectionFor(request.safeIntegers)

      return {
        id: request.id,
        _tag: 'Query',
        value: await executeRows(db, activeInit.readonly, request.text, request.params),
      }
    }
    case 'Values': {
      const db = await connectionFor(request.safeIntegers)

      return {
        id: request.id,
        _tag: 'Values',
        value: await executeValues(db, activeInit.readonly, request.text, request.params),
      }
    }
    case 'TaskProgress':
      return {
        id: request.id,
        _tag: 'TaskProgress',
        value: readTaskProgressWorker(activeDb, queryCache, request.threads),
      }
    case 'Append':
      return {
        id: request.id,
        _tag: 'Append',
        value: await appendEvents(activeDb, request.threadId, request.events, request.recordedAt),
      }
    case 'WorkspaceSnapshot':
      return {
        id: request.id,
        _tag: 'WorkspaceSnapshot',
        value: readWorkspaceSnapshotWorker(activeDb, queryCache),
      }
  }
}

const handleInbound = async (message: WorkerInbound) => {
  if (message._tag === 'Init') {
    activeInit = message

    try {
      activeDb = await openDatabase(message, false)
    } catch (error) {
      openError = serializeSqlError(error, 'connect')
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
