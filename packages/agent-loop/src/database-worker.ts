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
  WorkspaceSnapshotData,
} from './database-protocol.ts'
import { appendEvents } from './database-worker-append.ts'
import {
  makeWorkerQueryCache,
  readTaskProgressWorker,
  readWorkspaceCheckpoint,
  readWorkspaceSnapshotWorker,
} from './database-worker-queries.ts'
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

const reusableStamp = (
  projection: 'workspace' | 'tasks',
  version: ReturnType<typeof projectionVersion.current>,
  result: Parameters<typeof withinProjectionBudget>[0],
) => {
  if (!withinProjectionBudget(result)) {
    return null
  }

  const hasActiveRuns =
    result._tag === 'WorkspaceSnapshot' &&
    result.value?.rows.some((row) => row.settledKind === 'Active')

  const stampOf = (sample: typeof version) =>
    hasActiveRuns ? (sample.activeStamp ?? sample.stamp) : sample.stamp

  const stamp = stampOf(version)

  return stampOf(projectionVersion.current(projection)) === stamp ? stamp : null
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
  const version = projectionVersion.current(projection)

  if (request.stamp === version.stamp || request.stamp === version.activeStamp) {
    return { id, _tag: 'Unchanged' }
  }

  const result =
    request._tag === 'WorkspaceSnapshot'
      ? { _tag: request._tag, value: readWorkspaceSnapshotWorker(db, queryCache) }
      : { _tag: request._tag, value: readTaskProgressWorker(db, queryCache, null) }

  const reusable = reusableStamp(projection, version, result)

  return result._tag === 'WorkspaceSnapshot'
    ? workspaceResponse(id, result.value, reusable, version.revision)
    : { ...result, id, stamp: reusable }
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
    case 'WorkspaceSnapshot':
      return readProjection(db, request)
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
