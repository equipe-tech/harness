import type { ThreadId } from '@harness/contracts/ids'
import { Context, Deferred, Effect, Exit, Pool, Scope } from 'effect'
import { SqlClient, Statement } from 'effect/sql'
import type { SqlConnection } from 'effect/sql'
import type { SqlError } from 'effect/sql/SqlError'

import { deserializeSqlError, lostWorkerError } from './database-protocol.ts'
import type {
  AppendInput,
  AppendWrite,
  Lookup,
  ProjectionNotice,
  TaskProgressRow,
  WorkerInit,
  WorkerRequest,
  WorkerResponse,
  WorkerSuccess,
} from './database-protocol.ts'
import { makeLookupBorrower, statementConnection } from './database-statements.ts'
import { makeProjectionMonitor } from './projection-monitor.ts'
import { makeQueuedAppend } from './queued-database-append.ts'
import { coalesceQueuedRead } from './queued-database-read.ts'
import { makeReaderAdmission, ReaderPriority } from './reader-admission.ts'
import { trackReaderVersions } from './reader-versions.ts'
import { makeWorkspaceSnapshotReads } from './workspace-snapshot-reads.ts'

const entry = new URL('./database-worker.ts', import.meta.url)

const closeTimeoutMs = 1000

export const RequestPolicy = Context.Reference<{
  readonly limitMs: number
  readonly interrupt: 'Wait' | 'Retire'
}>('harness/RequestPolicy', {
  defaultValue: () => ({ limitMs: 120_000, interrupt: 'Wait' }),
})

export type StartDatabaseWorker = (entry: URL, readonly: boolean) => Worker

type WriterActivity = {
  readonly checkout: Effect.Effect<void, never, Scope.Scope>
  readonly retiring: () => () => void
}

type PendingRequest = {
  readonly reply: Deferred.Deferred<WorkerSuccess, SqlError>
  readonly timer: ReturnType<typeof setTimeout>
}

const cachedRead = <A>(
  request: (stamp: string | null) => Effect.Effect<
    | { readonly _tag: 'Unchanged' }
    | {
        readonly _tag: 'TaskProgress'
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
  workspaceReads: ReturnType<typeof makeWorkspaceSnapshotReads>,
  activity: WriterActivity | undefined,
) {
  const worker = startWorker(entry, readonly)
  const exited = Deferred.makeUnsafe<void>()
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
      if (activity && pending.size > 0) {
        worker.addEventListener('close', activity.retiring(), { once: true })
      }

      worker.unref()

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

  worker.addEventListener(
    'close',
    () => {
      stop('Closed')

      Deferred.doneUnsafe(exited, Effect.void)
    },
    { once: true },
  )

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

  const send = (
    makeRequest: (id: number) => WorkerRequest,
    timeoutMs?: number,
  ): Effect.Effect<WorkerSuccess, SqlError> =>
    Effect.uninterruptibleMask((restore) =>
      Effect.flatMap(RequestPolicy, ({ limitMs, interrupt }) => {
        if (closed) {
          return Effect.fail(lostWorkerError())
        }

        const id = nextId

        nextId += 1

        const reply = Deferred.makeUnsafe<WorkerSuccess, SqlError>()
        const timer = setTimeout(retire, timeoutMs ?? limitMs)

        pending.set(id, { reply, timer })

        const request = makeRequest(id)

        worker.postMessage(request)

        const answer = Deferred.await(reply)

        return (
          interrupt === 'Retire'
            ? Effect.onInterrupt(restore(answer), () => Effect.sync(retire))
            : answer
        ).pipe(
          Effect.withSpan(
            'database.worker.reply',
            {
              attributes: { role: readonly ? 'reader' : 'writer', operation: request._tag },
            },
            { captureStackTrace: false },
          ),
        )
      }),
    )

  yield* Effect.addFinalizer(() =>
    closed || pending.size > 0
      ? Effect.sync(retire)
      : send((id) => ({ _tag: 'Close', id }), closeTimeoutMs).pipe(
          Effect.ensuring(Effect.sync(retire)),
          Effect.catch(() => Deferred.await(exited)),
        ),
  )

  const reply = <Tag extends WorkerSuccess['_tag']>(
    makeRequest: (id: number) => WorkerRequest,
    ...tags: ReadonlyArray<Tag>
  ) =>
    Effect.filterOrFail(
      send(makeRequest),
      (response): response is Extract<WorkerSuccess, { _tag: Tag }> =>
        tags.some((tag) => tag === response._tag),
      lostWorkerError,
    )

  const rows = (text: string, params: ReadonlyArray<unknown>) =>
    Effect.flatMap(SqlClient.SafeIntegers, (safeIntegers) =>
      Effect.map(
        reply((id) => ({ _tag: 'Query', id, text, params, safeIntegers }), 'Query'),
        ({ value }) => value,
      ),
    )

  const values = (text: string, params: ReadonlyArray<unknown>) =>
    Effect.flatMap(SqlClient.SafeIntegers, (safeIntegers) =>
      Effect.map(
        reply((id) => ({ _tag: 'Values', id, text, params, safeIntegers }), 'Values'),
        ({ value }) => value,
      ),
    )

  const openTasks = cachedRead<ReadonlyArray<TaskProgressRow>>((stamp) =>
    reply(
      (id) => ({ _tag: 'TaskProgress', id, threads: null, stamp }),
      'TaskProgress',
      'Unchanged',
    ),
  )

  const snapshot = workspaceReads((stamp, after) =>
    reply(
      (id) => ({ _tag: 'WorkspaceSnapshot', id, stamp, after }),
      'WorkspaceSnapshot',
      'WorkspaceChanges',
      'Unchanged',
    ),
  )

  return {
    connection: statementConnection(rows, values),
    lookup: (group: ReadonlyArray<Lookup>) =>
      Effect.map(
        reply((id) => ({ _tag: 'Lookups', id, group }), 'Lookups'),
        ({ value }) => value,
      ),
    closed: () => closed,
    taskProgress: (threads: ReadonlyArray<ThreadId> | null) =>
      threads === null
        ? openTasks
        : Effect.map(
            reply((id) => ({ _tag: 'TaskProgress', id, threads, stamp: null }), 'TaskProgress'),
            ({ value }) => value,
          ),
    append: (group: ReadonlyArray<AppendWrite>) =>
      Effect.map(
        reply((id) => ({ _tag: 'Append', id, group }), 'Append'),
        ({ value }) => value,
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
  committed?: (request: AppendInput) => void,
  projectionIntervalMs?: number,
  activity?: WriterActivity,
) {
  const monitor = makeProjectionMonitor(projectionIntervalMs)
  const workspaceReads = makeWorkspaceSnapshotReads()
  const size = readonly ? 2 : 1

  const pool = yield* Pool.make({
    size,
    acquire: acquire(
      filename,
      readonly,
      startWorker,
      readonly ? monitor : undefined,
      workspaceReads,
      activity,
    ),
  })

  const lease = readonly
    ? Effect.andThen(makeReaderAdmission(size), checkout(pool))
    : checkout(pool)

  const scope = yield* Effect.scope
  const { append, barrier } = makeQueuedAppend(lease, scope, committed)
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
    acquirer: activity ? Effect.tap(acquirer, () => activity.checkout) : acquirer,
    compiler: Statement.makeCompilerSqlite(),
    spanAttributes: [
      ['db.system.name', 'sqlite'],
      ['db.worker.role', readonly ? 'reader' : 'writer'],
    ],
    beginTransaction: readonly ? 'BEGIN' : 'BEGIN IMMEDIATE',
    releaseSavepoint: (name) => `RELEASE SAVEPOINT ${name}`,
    isTransaction: (connection) =>
      connections.get(connection)?.closed() === false ? true : lostWorkerError(),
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
    trackVersions: trackReaderVersions(sql, size),
    taskProgress: (threads: ReadonlyArray<ThreadId> | null) =>
      threads === null
        ? openTasks
        : Effect.scoped(Effect.flatMap(lease, (worker) => worker.taskProgress(threads))).pipe(
            Effect.provideService(ReaderPriority, 'Tasks'),
          ),
    append,
    workspaceSnapshot: () => snapshot,
  }
})
