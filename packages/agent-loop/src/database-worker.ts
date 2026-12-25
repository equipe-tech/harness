import { constants, Database } from 'bun:sqlite'
import type { SQLQueryBindings } from 'bun:sqlite'

import { projectionIntervalMs, serializeSqlError } from './database-protocol.ts'
import type {
  Lookup,
  LookupResult,
  SerializedSqlError,
  WorkerInbound,
  WorkerInit,
  WorkerRequest,
  WorkerResponse,
  WorkspaceStamps,
} from './database-protocol.ts'
import { appendEvents } from './database-worker-append.ts'
import {
  makeWorkerQueryCache,
  readTaskProgressWorker,
  readWorkspaceCheckpoint,
  readWorkspaceSnapshotWorker,
} from './database-worker-queries.ts'
import { projectionBytes, workspaceBudgetBytes, workspaceBytes } from './projection-budget.ts'
import { makeProjectionProbe } from './projection-probe.ts'
import { makeProjectionVersion } from './projection-revisions.ts'

declare const self: Worker

const reusableWalBytes = 8 * 1024 * 1024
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

      db.run(`PRAGMA journal_size_limit = ${reusableWalBytes}`)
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

const beginImmediate = async (db: Database) => {
  const deadline = performance.now() + writerBusyTimeoutMs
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
    db.run(`PRAGMA busy_timeout = ${writerBusyTimeoutMs}`)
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

const queryRows = (
  db: Database,
  text: string,
  params: ReadonlyArray<unknown>,
  safeIntegers: boolean,
) => {
  const statement = db.query<object, Array<SQLQueryBindings>>(text)

  statement.safeIntegers(safeIntegers)

  return statement.all(...toSqlBindings(params))
}

const lookup = (db: Database, request: Lookup): LookupResult => {
  try {
    return {
      _tag: 'Rows',
      value: queryRows(db, request.text, request.params, request.safeIntegers),
    }
  } catch (error) {
    return { _tag: 'Rejected', error: serializeSqlError(error, 'execute') }
  }
}

const executeRows = async (
  db: Database,
  readonly: boolean,
  text: string,
  params: ReadonlyArray<unknown>,
  safeIntegers: boolean,
): Promise<ReadonlyArray<object>> => {
  if (!readonly && params.length === 0 && text.trim() === 'BEGIN IMMEDIATE') {
    await beginImmediate(db)

    return []
  }

  return queryRows(db, text, params, safeIntegers)
}

const executeValues = async (
  db: Database,
  readonly: boolean,
  text: string,
  params: ReadonlyArray<unknown>,
  safeIntegers: boolean,
): Promise<ReadonlyArray<ReadonlyArray<unknown>>> => {
  if (!readonly && params.length === 0 && text.trim() === 'BEGIN IMMEDIATE') {
    await beginImmediate(db)

    return []
  }

  const statement = db.query<object, Array<SQLQueryBindings>>(text)

  statement.safeIntegers(safeIntegers)

  return statement.values(...toSqlBindings(params))
}

let active: { readonly db: Database; readonly init: WorkerInit } | undefined
let openError: SerializedSqlError | null = null
const queryCache = makeWorkerQueryCache()
let projectionVersion: ReturnType<typeof makeProjectionVersion>

const taskBudgetBytes = 1024 * 1024

const readTasks = (
  db: Database,
  { id, stamp, threads }: Extract<WorkerRequest, { readonly _tag: 'TaskProgress' }>,
): WorkerResponse => {
  if (threads !== null) {
    return {
      id,
      _tag: 'TaskProgress',
      stamp: null,
      value: readTaskProgressWorker(db, queryCache, threads),
    }
  }

  const version = projectionVersion.current('tasks')

  if (stamp === version.stamp) {
    return { id, _tag: 'Unchanged' }
  }

  const value = readTaskProgressWorker(db, queryCache, null)

  const reusable =
    value !== null &&
    projectionBytes(value, taskBudgetBytes) <= taskBudgetBytes &&
    projectionVersion.current('tasks').stamp === version.stamp

  return { id, _tag: 'TaskProgress', stamp: reusable ? version.stamp : null, value }
}

const stableStamps = (before: ReturnType<typeof projectionVersion.current>): WorkspaceStamps => {
  const after = projectionVersion.current('workspace')

  return {
    stamp: after.stamp === before.stamp ? before.stamp : null,
    activeStamp: after.activeStamp === before.activeStamp ? before.activeStamp : null,
    revision: before.journal?.revision,
  }
}

const readWorkspace = (
  db: Database,
  { id, stamp, after }: Extract<WorkerRequest, { readonly _tag: 'WorkspaceSnapshot' }>,
): WorkerResponse => {
  const version = projectionVersion.current('workspace')

  if (stamp === version.stamp || stamp === version.activeStamp) {
    return { id, _tag: 'Unchanged' }
  }

  const covered = after?.schema === version.journal?.schema ? after : null
  const result = readWorkspaceSnapshotWorker(db, queryCache, covered)
  const stamps = stableStamps(version)

  if (!result) {
    return { id, _tag: 'WorkspaceSnapshot', stamps, value: null, size: null }
  }

  if (result._tag === 'WorkspaceChanges') {
    return { id, stamps, ...result }
  }

  const { schema, threads, snapshot } = result
  const bytes = workspaceBytes(snapshot)

  return {
    id,
    _tag: 'WorkspaceSnapshot',
    stamps,
    value: snapshot,
    size: bytes <= workspaceBudgetBytes ? { schema, threads, bytes } : null,
  }
}

const readLookups = (
  db: Database,
  readonly: boolean,
  request: Extract<WorkerRequest, { readonly _tag: 'Lookups' }>,
): WorkerResponse => {
  if (!readonly) {
    throw new Error('Lookups require a read-only connection')
  }

  return {
    id: request.id,
    _tag: 'Lookups',
    value: request.group.map((member) => lookup(db, member)),
  }
}

const dispatchRequest = async (request: WorkerRequest): Promise<WorkerResponse> => {
  if (openError !== null) {
    return { id: request.id, _tag: 'Error', error: openError }
  }

  if (!active) {
    return {
      id: request.id,
      _tag: 'Error',
      error: serializeSqlError('Database worker not initialized', 'connect'),
    }
  }

  const { db, init } = active

  switch (request._tag) {
    case 'Close':
      clearInterval(monitoring)

      db.close()

      active = undefined

      return { id: request.id, _tag: 'Closed' }
    case 'Lookups':
      return readLookups(db, init.readonly, request)
    case 'Query':
      return {
        id: request.id,
        _tag: 'Query',
        value: await executeRows(
          db,
          init.readonly,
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
          db,
          init.readonly,
          request.text,
          request.params,
          request.safeIntegers,
        ),
      }
    case 'TaskProgress':
      return readTasks(db, request)
    case 'WorkspaceSnapshot':
      return readWorkspace(db, request)
    case 'Append':
      return {
        id: request.id,
        _tag: 'Append',
        value: await appendEvents(db, request.group, beginImmediate),
      }
  }
}

let monitoring: ReturnType<typeof setInterval> | undefined

const handleInbound = async (message: WorkerInbound) => {
  if (message._tag === 'Init') {
    try {
      const database = await openDatabase(message)

      active = { db: database, init: message }

      projectionVersion = makeProjectionVersion(database, (db) =>
        readWorkspaceCheckpoint(db, queryCache),
      )
    } catch (error) {
      openError = serializeSqlError(error, 'connect')
    }

    return
  }

  if (message._tag === 'Monitor') {
    clearInterval(monitoring)

    if (message.enabled && active?.init.readonly) {
      const probe = makeProjectionProbe(active.db, projectionVersion, (notice) =>
        self.postMessage(notice),
      )

      monitoring = setInterval(probe, message.intervalMs ?? projectionIntervalMs)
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
