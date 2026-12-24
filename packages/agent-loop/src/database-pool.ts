import type { ThreadId } from '@harness/contracts/ids'
import { Clock, Deferred, Effect, Exit, Pool, References, Scope, Tracer } from 'effect'
import { SqlClient, Statement } from 'effect/sql'
import type { SqlConnection } from 'effect/sql'
import type { SqlError } from 'effect/sql/SqlError'

import { deserializeSqlError, lostWorkerError } from './database-protocol.ts'
import type {
  AppendResult,
  AppendWrite,
  Lookup,
  LookupResult,
  ProjectionNotice,
  TaskProgressRow,
  ThreadAdmissionRead,
  WorkerInit,
  WorkerRequest,
  WorkerResponse,
  WorkerSuccess,
  WorkspaceSnapshotData,
} from './database-protocol.ts'
import { makeQueryText } from './database-query-text.ts'
import { makeLookupBorrower, statementConnection } from './database-statements.ts'
import { makeProjectionMonitor } from './projection-monitor.ts'
import { makeQueuedAppend } from './queued-database-append.ts'
import type { AppendCommitted } from './queued-database-append.ts'
import { coalesceQueuedRead } from './queued-database-read.ts'
import { makeQueuedThreadAdmission } from './queued-thread-admission.ts'
import { makeReaderAdmission, ReaderPriority } from './reader-admission.ts'
import { trackReaderVersions } from './reader-versions.ts'

const entry = new URL('./database-worker.ts', import.meta.url)

const slowReplyMicros = 10_000
const requestTimeoutMs = 120_000
const closeTimeoutMs = 1000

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
  const queries = readonly ? makeQueryText() : undefined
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

  worker.addEventListener('messageerror', retire, { once: true })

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

  const send = (
    makeRequest: (id: number) => WorkerRequest,
    timeoutMs = requestTimeoutMs,
  ): Effect.Effect<WorkerSuccess, SqlError> =>
    Effect.withFiber((fiber) => {
      if (closed) {
        return Effect.fail(lostWorkerError())
      }

      const id = nextId

      nextId += 1

      const reply = Deferred.makeUnsafe<WorkerSuccess, SqlError>()
      const timer = setTimeout(retire, timeoutMs)

      pending.set(id, { reply, timer })

      const request = makeRequest(id)

      try {
        worker.postMessage(request)
      } catch {
        retire()
      }

      const wait = Deferred.await(reply)

      if (
        !fiber.cache.tracerEnabled ||
        !fiber.cache.tracer ||
        fiber.cache.tracer === Tracer.nativeTracer
      ) {
        return Effect.uninterruptible(wait)
      }

      const tracer = fiber.cache.tracer
      const clock = fiber.getRef(Clock.Clock)
      const timing = fiber.getRef(References.TracerTimingEnabled)
      const startTime = timing ? clock.currentTimeNanosUnsafe() : 0n

      return Effect.uninterruptible(
        Effect.onExit(wait, (exit) => {
          const endTime = timing ? clock.currentTimeNanosUnsafe() : 0n

          if (
            Exit.isSuccess(exit) &&
            Math.round(Number(endTime - startTime) / 1000) < slowReplyMicros
          ) {
            return Effect.void
          }

          return Effect.makeSpan('database.worker.reply', {
            attributes: { role: readonly ? 'reader' : 'writer', operation: request._tag },
          }).pipe(
            Effect.withTracer({ span: (options) => tracer.span({ ...options, startTime }) }),
            Effect.map((span) => span.end(endTime, exit)),
          )
        }),
      )
    })

  yield* Effect.addFinalizer(() =>
    closed || pending.size > 0
      ? Effect.sync(retire)
      : send((id) => ({ _tag: 'Close', id }), closeTimeoutMs).pipe(
          Effect.ignore,
          Effect.ensuring(Effect.sync(retire)),
        ),
  )

  const rows = (text: string, params: ReadonlyArray<unknown>) =>
    Effect.flatMap(SqlClient.SafeIntegers, (safeIntegers) =>
      Effect.flatMap(
        send((id) => ({
          _tag: 'Query',
          id,
          text: queries?.encode(id, text) ?? text,
          params,
          safeIntegers,
        })),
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
    connection: statementConnection(rows, values),
    lookup: (group: ReadonlyArray<Lookup>): Effect.Effect<ReadonlyArray<LookupResult>, SqlError> =>
      Effect.flatMap(
        send((id) => ({ _tag: 'Lookups', id, group })),
        (response) =>
          response._tag === 'Lookups'
            ? Effect.succeed(response.value)
            : Effect.fail(lostWorkerError()),
      ),
    admitThreads: (group: ReadonlyArray<ThreadAdmissionRead>) =>
      Effect.flatMap(
        send((id) => ({ _tag: 'ThreadAdmission', id, group })),
        (response) =>
          response._tag === 'ThreadAdmission'
            ? Effect.succeed(response.value)
            : Effect.fail(lostWorkerError()),
      ),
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
    append: (
      group: ReadonlyArray<AppendWrite>,
    ): Effect.Effect<ReadonlyArray<AppendResult>, SqlError> =>
      Effect.flatMap(
        send((id) => ({ _tag: 'Append', id, group })),
        (response) =>
          response._tag === 'Append'
            ? Effect.succeed(response.value)
            : Effect.fail(lostWorkerError()),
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
  committed?: AppendCommitted,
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

  const scope = yield* Effect.scope
  const { append, commit, barrier } = makeQueuedAppend(lease, scope, committed)
  const idle = Effect.map(Pool.stats(pool), (stats) => stats.idle > 0 && stats.pending === 0)
  const connections = new WeakMap<SqlConnection.Connection, WorkerLease>()

  const acquirer: Effect.Effect<SqlConnection.Connection, SqlError, Scope.Scope> = Effect.map(
    readonly ? lease : Effect.andThen(barrier, lease),
    (worker) => {
      connections.set(worker.connection, worker)

      return worker.connection
    },
  )

  const sql = yield* SqlClient.make({
    driver: 'sqlite-bun-worker',
    borrower: readonly ? makeLookupBorrower(lease, scope, idle) : undefined,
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
    idle,
    monitor: monitor.subscribe,
    trackVersions: trackReaderVersions(sql, size),
    admitThread: makeQueuedThreadAdmission(lease, scope, idle),
    taskProgress: (threads: ReadonlyArray<ThreadId> | null) =>
      threads === null
        ? openTasks
        : Effect.scoped(Effect.flatMap(lease, (worker) => worker.taskProgress(threads))).pipe(
            Effect.provideService(ReaderPriority, 'Tasks'),
          ),
    append,
    commit,
    workspaceSnapshot: () => snapshot,
  }
})
