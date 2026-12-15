import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Clock, Deferred, Effect, Exit, Pool, Scope, Stream } from 'effect'
import { SqlClient, Statement } from 'effect/sql'
import type { SqlConnection } from 'effect/sql'
import type { SqlError } from 'effect/sql/SqlError'

import { deserializeSqlError, lostWorkerError } from './database-protocol.ts'
import type {
  AppendReceipt,
  TaskProgressRow,
  WorkerInit,
  WorkerRequest,
  WorkerResponse,
  WorkerSuccess,
} from './database-protocol.ts'

declare const HARNESS_BUNDLED: boolean

const entry = new URL(
  typeof HARNESS_BUNDLED === 'boolean' && HARNESS_BUNDLED
    ? './database-worker.js'
    : './database-worker.ts',
  import.meta.url,
)

const requestTimeoutMs = 120_000

export type StartDatabaseWorker = (entry: URL, readonly: boolean) => Worker

type PendingRequest = {
  readonly reply: Deferred.Deferred<WorkerSuccess, SqlError>
  readonly timer: ReturnType<typeof setTimeout>
}

const cachedRead = <A>(
  version: Effect.Effect<ReadonlyArray<unknown>, SqlError>,
  read: Effect.Effect<A, SqlError>,
) => {
  let cached: { readonly data: number; readonly schema: number; readonly value: A } | undefined

  return Effect.gen(function* () {
    const [data, schema] = yield* version

    if (cached && cached.data === data && cached.schema === schema) {
      return cached.value
    }

    const value = yield* read

    if (typeof data === 'number' && typeof schema === 'number' && value !== null) {
      const [currentData, currentSchema] = yield* version

      if (currentData === data && currentSchema === schema) {
        cached = { data, schema, value }
      }
    }

    return value
  })
}

const acquire = Effect.fnUntraced(function* (
  filename: string,
  readonly: boolean,
  startWorker: StartDatabaseWorker,
) {
  const worker = startWorker(entry, readonly)
  const pending = new Map<number, PendingRequest>()
  let closed = false
  let nextId = 1

  const stop = () => {
    if (closed) {
      return
    }

    closed = true

    const failure = Effect.fail(lostWorkerError())

    for (const item of pending.values()) {
      clearTimeout(item.timer)

      Deferred.doneUnsafe(item.reply, failure)
    }

    pending.clear()
  }

  worker.addEventListener('close', stop, { once: true })

  worker.addEventListener('error', stop, { once: true })

  worker.addEventListener('message', (event: MessageEvent<WorkerResponse>) => {
    const response = event.data
    const item = pending.get(response.id)

    if (item === undefined) {
      return
    }

    clearTimeout(item.timer)

    pending.delete(response.id)

    if (response._tag === 'Error') {
      const error = deserializeSqlError(response.error)

      if (error.reason._tag === 'ConnectionError') {
        stop()
      }

      Deferred.doneUnsafe(item.reply, Effect.fail(error))

      return
    }

    Deferred.doneUnsafe(item.reply, Effect.succeed(response))
  })

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      stop()

      worker.terminate()
    }),
  )

  const init: WorkerInit = { _tag: 'Init', filename, readonly }

  worker.postMessage(init)

  const send = (
    makeRequest: (id: number) => WorkerRequest,
  ): Effect.Effect<WorkerSuccess, SqlError> =>
    Effect.suspend(() => {
      if (closed) {
        return Effect.fail(lostWorkerError())
      }

      const id = nextId

      nextId += 1

      const reply = Deferred.makeUnsafe<WorkerSuccess, SqlError>()
      const timer = setTimeout(stop, requestTimeoutMs)

      pending.set(id, { reply, timer })

      worker.postMessage(makeRequest(id))

      return Deferred.await(reply).pipe(Effect.uninterruptible)
    })

  const rows = (text: string, params: ReadonlyArray<unknown>) =>
    Effect.flatMap(SqlClient.SafeIntegers, (safeIntegers) =>
      Effect.flatMap(
        send((id) => ({ _tag: 'Query', id, text, params, safeIntegers })),
        (response) =>
          response._tag === 'Query'
            ? Effect.succeed(response.value)
            : Effect.fail(lostWorkerError()),
      ),
    )

  const values = (text: string, params: ReadonlyArray<unknown>) =>
    Effect.flatMap(SqlClient.SafeIntegers, (safeIntegers) =>
      Effect.flatMap(
        send((id) => ({ _tag: 'Values', id, text, params, safeIntegers })),
        (response) =>
          response._tag === 'Values'
            ? Effect.succeed(response.value)
            : Effect.fail(lostWorkerError()),
      ),
    )

  const execute: SqlConnection.Connection['execute'] = (text, params, transformRows) =>
    transformRows ? Effect.map(rows(text, params), transformRows) : rows(text, params)

  const connection: SqlConnection.Connection = {
    execute,
    executeRaw: rows,
    executeValues: values,
    executeValuesUnprepared: values,
    executeUnprepared: execute,
    executeStream: () => Stream.die('SQLite streaming is not supported'),
  }

  const version = Effect.map(
    values(
      'SELECT data_version, schema_version FROM pragma_data_version, pragma_schema_version',
      [],
    ),
    (result) => result[0] ?? [],
  )

  const taskProgress = (
    threads: ReadonlyArray<ThreadId> | null,
  ): Effect.Effect<ReadonlyArray<TaskProgressRow> | null, SqlError> =>
    Effect.flatMap(
      send((id) => ({ _tag: 'TaskProgress', id, threads })),
      (response) =>
        response._tag === 'TaskProgress'
          ? Effect.succeed(response.value)
          : Effect.fail(lostWorkerError()),
    )

  const openTasks = cachedRead(version, taskProgress(null))

  const snapshot = cachedRead(
    version,
    Effect.flatMap(
      send((id) => ({ _tag: 'WorkspaceSnapshot', id })),
      (response) =>
        response._tag === 'WorkspaceSnapshot'
          ? Effect.succeed(response.value)
          : Effect.fail(lostWorkerError()),
    ),
  )

  return {
    connection,
    closed: () => closed,
    taskProgress: (threads: ReadonlyArray<ThreadId> | null) =>
      threads === null ? openTasks : taskProgress(threads),
    append: (request: {
      readonly threadId: ThreadId
      readonly events: ReadonlyArray<ThreadEventData>
    }): Effect.Effect<ReadonlyArray<AppendReceipt>, SqlError> =>
      Effect.flatMap(Clock.currentTimeMillis, (recordedAt) =>
        Effect.flatMap(
          send((id) => ({
            _tag: 'Append',
            id,
            threadId: request.threadId,
            events: request.events,
            recordedAt,
          })),
          (response) =>
            response._tag === 'Append'
              ? Effect.succeed(response.value)
              : Effect.fail(lostWorkerError()),
        ),
      ),
    workspaceSnapshot: () => snapshot,
  }
})

type WorkerLease = Effect.Success<ReturnType<typeof acquire>>

const checkout = (pool: Pool.Pool<WorkerLease, never>) =>
  Effect.gen(function* () {
    const owner = yield* Effect.scope

    while (true) {
      const scope = yield* Scope.fork(owner)
      const lease = yield* Scope.provide(Pool.get(pool), scope)

      yield* Scope.addFinalizerExit(scope, () =>
        lease.closed() ? Pool.invalidate(pool, lease) : Effect.void,
      )

      if (!lease.closed()) {
        return lease
      }

      yield* Scope.close(scope, Exit.void)
    }
  })

export const databasePool = Effect.fnUntraced(function* (
  filename: string,
  readonly: boolean,
  startWorker: StartDatabaseWorker = (url) => new Worker(url),
) {
  const pool = yield* Pool.make({
    size: readonly ? 2 : 1,
    acquire: acquire(filename, readonly, startWorker),
  })

  const lease = checkout(pool)
  const connections = new WeakMap<SqlConnection.Connection, WorkerLease>()

  const acquirer: Effect.Effect<SqlConnection.Connection, SqlError, Scope.Scope> = Effect.map(
    lease,
    (worker) => {
      connections.set(worker.connection, worker)

      return worker.connection
    },
  )

  const sql = yield* SqlClient.make({
    driver: 'sqlite-bun-worker',
    acquirer,
    compiler: Statement.makeCompilerSqlite(),
    spanAttributes: [
      ['db.system.name', 'sqlite'],
      ['db.worker.role', readonly ? 'reader' : 'writer'],
    ],
    beginTransaction: readonly ? 'BEGIN' : 'BEGIN IMMEDIATE',
    releaseSavepoint: (name) => `RELEASE SAVEPOINT ${name}`,
    isTransaction: (connection) => connections.get(connection)?.closed() === false,
    onCommitFailure: (connection) => {
      const worker = connections.get(connection)

      return worker === undefined || worker.closed() ? Effect.void : Pool.invalidate(pool, worker)
    },
  })

  return {
    sql,
    taskProgress: (threads: ReadonlyArray<ThreadId> | null) =>
      Effect.scoped(Effect.flatMap(lease, (worker) => worker.taskProgress(threads))),
    append: (input: Parameters<WorkerLease['append']>[0]) =>
      Effect.scoped(Effect.flatMap(lease, (worker) => worker.append(input))),
    workspaceSnapshot: () =>
      Effect.scoped(Effect.flatMap(lease, (worker) => worker.workspaceSnapshot())),
  }
})
