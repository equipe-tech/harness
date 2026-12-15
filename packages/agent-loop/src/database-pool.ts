import { BunWorker } from '@effect/platform-bun'
import type { ThreadId } from '@harness/contracts/ids'
import { Deferred, Effect, Exit, Layer, Pool, Scope, Stream } from 'effect'
import { RpcClient, RpcWorker } from 'effect/rpc'
import { SqlClient, Statement } from 'effect/sql'
import type { SqlConnection } from 'effect/sql'
import { ConnectionError, SqlError, isSqlError } from 'effect/sql/SqlError'

import { DatabaseLocation, DatabaseRpc } from './database-rpc.ts'

declare const HARNESS_BUNDLED: boolean

const entry = new URL(
  typeof HARNESS_BUNDLED === 'boolean' && HARNESS_BUNDLED
    ? './database-worker.js'
    : './database-worker.ts',
  import.meta.url,
)

const lost = () =>
  new SqlError({
    reason: new ConnectionError({ cause: 'Database worker unavailable', operation: 'execute' }),
  })

export type StartDatabaseWorker = (entry: URL, readonly: boolean) => Worker

const acquire = Effect.fnUntraced(function* (
  location: typeof DatabaseLocation.Type,
  startWorker: StartDatabaseWorker,
) {
  const closed = yield* Deferred.make<never, SqlError>()
  const stop = () => Deferred.doneUnsafe(closed, Effect.fail(lost()))

  const platform = BunWorker.layer(() => {
    const worker = startWorker(entry, location.readonly)

    worker.addEventListener('close', stop, { once: true })

    worker.addEventListener('error', stop, { once: true })

    return worker
  })

  const protocol = RpcClient.layerProtocolWorker({ size: 1, concurrency: 1 }).pipe(
    Layer.provide([
      platform,
      RpcWorker.layerInitialMessage(DatabaseLocation, Effect.succeed(location)),
    ]),
  )

  const context = yield* Layer.build(protocol).pipe(Effect.mapError(lost))

  const client = yield* RpcClient.make(DatabaseRpc, { disableTracing: true }).pipe(
    Effect.provideContext(context),
  )

  const send = <A, E>(request: Effect.Effect<A, E>) =>
    Effect.suspend(() =>
      Deferred.isDoneUnsafe(closed)
        ? Effect.fail(lost())
        : request.pipe(
            Effect.interruptible,
            Effect.timeoutOrElse({
              duration: '2 minutes',
              orElse: () => Effect.fail(lost()),
            }),
            Effect.raceFirst(Effect.interruptible(Deferred.await(closed))),
            Effect.mapError((error) => (isSqlError(error) ? error : lost())),
            Effect.tapError(({ reason }) =>
              reason._tag === 'ConnectionError' ? Effect.sync(stop) : Effect.void,
            ),
            Effect.uninterruptible,
          ),
    )

  const rows = (text: string, params: ReadonlyArray<unknown>) =>
    Effect.flatMap(SqlClient.SafeIntegers, (safeIntegers) =>
      send(client.Query({ text, params, safeIntegers })),
    )

  const values = (text: string, params: ReadonlyArray<unknown>) =>
    Effect.flatMap(SqlClient.SafeIntegers, (safeIntegers) =>
      send(client.Values({ text, params, safeIntegers })),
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

  return {
    connection,
    closed: () => Deferred.isDoneUnsafe(closed),
    taskProgress: (threads: ReadonlyArray<ThreadId> | null) =>
      send(client.TaskProgress({ threads })),
    append: (request: Parameters<typeof client.Append>[0]) => send(client.Append(request)),
  }
})

type WorkerLease = Effect.Success<ReturnType<typeof acquire>>

const checkout = (pool: Pool.Pool<WorkerLease, SqlError>) =>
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
    acquire: acquire({ filename, readonly }, startWorker),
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
  }
})
