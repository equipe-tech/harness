import { BunWorkerRunner } from '@effect/platform-bun'
import { SqliteClient } from '@effect/sql-sqlite-bun'
import { Effect, Layer } from 'effect'
import { Reactivity } from 'effect/reactivity'
import { RpcServer, RpcWorker } from 'effect/rpc'
import { SqlClient } from 'effect/sql'
import { SqlError, UnknownError, isSqlError } from 'effect/sql/SqlError'

import { DatabaseLocation, DatabaseRpc } from './database-rpc.ts'
import { eventWriter } from './event-writer.ts'
import { projectedTasks } from './open-task-runs.ts'

const databaseFailure = (cause: unknown) =>
  isSqlError(cause) ? cause : new SqlError({ reason: new UnknownError({ cause }) })

const handlers = DatabaseRpc.toLayer(
  Effect.gen(function* () {
    const location = yield* RpcWorker.initialMessage(DatabaseLocation)

    const database = yield* SqliteClient.make({
      ...location,
      busyTimeout: location.readonly ? '250 millis' : '5 seconds',
    }).pipe(Effect.result)

    const connection = Effect.fromResult(database)

    return DatabaseRpc.of({
      Query: ({ text, params, safeIntegers }) =>
        Effect.flatMap(connection, (sql) => sql.unsafe(text, params)).pipe(
          Effect.provideService(SqlClient.SafeIntegers, safeIntegers),
        ),
      Values: ({ text, params, safeIntegers }) =>
        Effect.flatMap(connection, (sql) => sql.unsafe(text, params).values).pipe(
          Effect.provideService(SqlClient.SafeIntegers, safeIntegers),
        ),
      TaskProgress: ({ threads }) =>
        connection.pipe(
          Effect.flatMap((sql) => projectedTasks(sql, threads)),
          Effect.mapError(databaseFailure),
        ),
      Append: ({ threadId, events }) =>
        Effect.gen(function* () {
          const sql = yield* connection
          const write = eventWriter(sql)

          return yield* sql.withTransaction(
            Effect.forEach(events, (event) =>
              write(threadId, event).pipe(
                Effect.map(({ sequence, recordedAt }) => ({ sequence, recordedAt })),
              ),
            ),
          )
        }).pipe(Effect.mapError(databaseFailure)),
    })
  }),
)

RpcServer.layer(DatabaseRpc).pipe(
  Layer.provide(handlers),
  Layer.provide([RpcServer.layerProtocolWorkerRunner, Reactivity.layer]),
  Layer.provide(BunWorkerRunner.layer),
  Layer.launch,
  Effect.runFork,
)
