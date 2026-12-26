import { threadDatabaseReader, threadDatabaseWriter } from '@harness/agent-loop/thread-database'
import { defaultWorkerLimit, WorkerLimit } from '@harness/contracts/worker-limit'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Context, Effect, Layer, Schema } from 'effect'
import { SqlClient } from 'effect/sql'

import { unavailable } from './workspace-unavailable.ts'

const setting = 'worker_limit'
const stored = Schema.fromJsonString(WorkerLimit)
const decode = Schema.decodeUnknownEffect(stored)
const encode = Schema.encodeEffect(stored)

export const readWorkerLimit = (database: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient

    const [row] = yield* sql<{ readonly value: string }>`
      SELECT value FROM workspace_settings WHERE name = ${setting}
    `

    if (row === undefined) {
      return defaultWorkerLimit
    }

    return yield* decode(row.value).pipe(
      Effect.tapError((error) => Effect.logWarning('Ignored an invalid worker limit', error)),
      Effect.orElseSucceed(() => defaultWorkerLimit),
    )
  }).pipe(Effect.provide(threadDatabaseReader(database)))

const saveWorkerLimit = (database: string, limit: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const value = yield* encode(limit)

    yield* sql`
      INSERT INTO workspace_settings (name, value) VALUES (${setting}, ${value})
      ON CONFLICT (name) DO UPDATE SET value = excluded.value
    `

    return limit
  }).pipe(Effect.provide(threadDatabaseWriter(database)), Effect.mapError(unavailable))

export class WorkerLimitStore extends Context.Service<
  WorkerLimitStore,
  {
    readonly get: Effect.Effect<number, WorkspaceError>
    readonly set: (limit: number) => Effect.Effect<number, WorkspaceError>
  }
>()('@harness/server/WorkerLimitStore') {
  static readonly sqlite = (database: string) =>
    Layer.succeed(WorkerLimitStore, {
      get: readWorkerLimit(database).pipe(Effect.mapError(unavailable)),
      set: (limit) => saveWorkerLimit(database, limit),
    })

  static readonly readOnly = Layer.succeed(WorkerLimitStore, {
    get: Effect.succeed(defaultWorkerLimit),
    set: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
  })
}
