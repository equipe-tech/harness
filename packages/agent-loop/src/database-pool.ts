import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Clock, Deferred, Effect, Exit, Pool, Scope, Stream } from 'effect'
import { SqlClient, Statement } from 'effect/sql'
import type { SqlConnection } from 'effect/sql'
import type { SqlError } from 'effect/sql/SqlError'

import { deserializeSqlError, lostWorkerError } from './database-protocol.ts'
import type {
  AppendReceipt,
  ProjectionNotice,
  TaskProgressRow,
  WorkerInit,
  WorkerRequest,
  WorkerResponse,
  WorkerSuccess,
  WorkspaceSnapshotData,
} from './database-protocol.ts'
import { makeProjectionMonitor } from './projection-monitor.ts'
import { coalesceQueuedRead } from './queued-database-read.ts'
import { makeReaderAdmission, ReaderPriority } from './reader-admission.ts'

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
  request: (stamp: string | null) => Effect.Effect<
    | { readonly _tag: 'Unchanged' }
    | {
        readonly _tag: 'TaskProgress' | 'WorkspaceSnapshot'
        readonly stamp: string | null
        readonly value: A | null
      },
    SqlError
  >,
) => {
  let cached: { readonly stamp: string; readonly value: A } | undefined

  return Effect.gen(function* () {
    const result = yield* request(cached?.stamp ?? null)

    if (result._tag === 'Unchanged') {
      return cached ? cached.value : yield* Effect.fail(lostWorkerError())
    }

    const { stamp, value } = result

    cached = stamp !== null && value !== null ? { stamp, value } : undefined

    return value
  })
}

const acquire = Effect.fnUntraced(function* (
  filename: string,
  readonly: boolean,
  startWorker: StartDatabaseWorker,
  monitor: ReturnType<typeof makeProjectionMonitor> | undefined,
) {
  const worker = startWorker(entry, readonly)
  const pending = new Map<number, PendingRequest>()
  let closed = false
  let nextId = 1

  const init: WorkerInit = { _tag: 'Init', filename, readonly }

  worker.postMessage(init)

  const detach = monitor?.attach(worker, () => pending.size > 0)

  const stop = (reason: 'Closed' | 'Retired') => {
    if (closed) {
      return
    }

    closed = true

    if (reason === 'Retired') {
      worker.terminate()
    }

    detach?.()

    const failure = Effect.fail(lostWorkerError())

    for (const item of pending.values()) {
      clearTimeout(item.timer)

      Deferred.doneUnsafe(item.reply, failure)
    }

    pending.clear()
  }

  const retire = () => stop('Retired')

  worker.addEventListener('close', () => stop('Closed'), { once: true })

  worker.addEventListener('error', retire, { once: true })

  worker.addEventListener('message', (event: MessageEvent<WorkerResponse | ProjectionNotice>) => {
    const response = event.data

    if (response._tag === 'ProjectionChanged') {
      monitor?.changed(worker, response)

      return
    }

    const item = pending.get(response.id)

    if (item === undefined) {
      return
    }

    clearTimeout(item.timer)

    pending.delete(response.id)

    if (response._tag === 'Error') {
      const error = deserializeSqlError(response.error)

      if (error.reason._tag === 'ConnectionError') {
        retire()
      }

      Deferred.doneUnsafe(item.reply, Effect.fail(error))

      return
    }

    Deferred.doneUnsafe(item.reply, Effect.succeed(response))
  })

  yield* Effect.addFinalizer(() => Effect.sync(retire))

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
      const timer = setTimeout(retire, requestTimeoutMs)

      pending.set(id, { reply, timer })

      const request = makeRequest(id)

      worker.postMessage(request)

      return Deferred.await(reply).pipe(
        Effect.withSpan(
          'database.worker.reply',
          {
            attributes: { role: readonly ? 'reader' : 'writer', operation: request._tag },
          },
          { captureStackTrace: false },
        ),
        Effect.uninterruptible,
      )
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

  const openTasks = cachedRead<ReadonlyArray<TaskProgressRow>>((stamp) =>
    Effect.flatMap(
      send((id) => ({ _tag: 'TaskProgress', id, threads: null, stamp })),
      (response) =>
        response._tag === 'TaskProgress' || response._tag === 'Unchanged'
          ? Effect.succeed(response)
          : Effect.fail(lostWorkerError()),
    ),
  )

  const snapshot = cachedRead<WorkspaceSnapshotData>((stamp) =>
    Effect.flatMap(
      send((id) => ({ _tag: 'WorkspaceSnapshot', id, stamp })),
      (response) =>
        response._tag === 'WorkspaceSnapshot' || response._tag === 'Unchanged'
          ? Effect.succeed(response)
          : Effect.fail(lostWorkerError()),
    ),
  )

  return {
    connection,
    closed: () => closed,
    taskProgress: (threads: ReadonlyArray<ThreadId> | null) =>
      threads === null
        ? openTasks
        : Effect.flatMap(
            send((id) => ({ _tag: 'TaskProgress', id, threads, stamp: null })),
            (response) =>
              response._tag === 'TaskProgress'
                ? Effect.succeed(response.value)
                : Effect.fail(lostWorkerError()),
          ),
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
  committed?: (request: Parameters<WorkerLease['append']>[0]) => void,
) {
  const monitor = makeProjectionMonitor()
  const size = readonly ? 2 : 1

  const pool = yield* Pool.make({
    size,
    acquire: acquire(filename, readonly, startWorker, readonly ? monitor : undefined),
  })

  const lease = readonly
    ? Effect.andThen(makeReaderAdmission(size), checkout(pool))
    : checkout(pool)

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

  const read = <A>(
    priority: 'Workspace' | 'Maintenance',
    dispatch: (worker: WorkerLease) => Effect.Effect<A, SqlError>,
  ) =>
    readonly
      ? coalesceQueuedRead(Effect.provideService(lease, ReaderPriority, priority), dispatch)
      : Effect.succeed(Effect.scoped(Effect.flatMap(lease, dispatch)))

  const snapshot = yield* read('Workspace', (worker) => worker.workspaceSnapshot())
  const openTasks = yield* read('Maintenance', (worker) => worker.taskProgress(null))

  return {
    sql,
    monitor: monitor.subscribe,
    taskProgress: (threads: ReadonlyArray<ThreadId> | null) =>
      threads === null
        ? openTasks
        : Effect.scoped(Effect.flatMap(lease, (worker) => worker.taskProgress(threads))).pipe(
            Effect.provideService(ReaderPriority, 'Tasks'),
          ),
    append: (input: Parameters<WorkerLease['append']>[0]) =>
      Effect.scoped(
        Effect.flatMap(lease, (worker) =>
          worker.append(input).pipe(
            Effect.tap(() => Effect.sync(() => committed?.(input))),
            Effect.uninterruptible,
          ),
        ),
      ),
    workspaceSnapshot: () => snapshot,
  }
})
