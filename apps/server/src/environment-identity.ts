import { threadDatabaseWriter } from '@harness/agent-loop/thread-database'
import { EnvironmentId } from '@harness/contracts/ids'
import { Effect, Schema } from 'effect'
import { SqlClient } from 'effect/sql'

const decodeIdentity = Schema.decodeUnknownEffect(
  Schema.Tuple([Schema.Struct({ singleton: Schema.Literal(1), id: EnvironmentId })]),
)

const initialize = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    yield* sql`
      CREATE TABLE IF NOT EXISTS environment_identity (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        id TEXT NOT NULL
      ) STRICT
    `

    const rows = yield* sql`SELECT singleton, id FROM environment_identity LIMIT 2`

    if (rows.length > 0) {
      const [saved] = yield* decodeIdentity(rows)

      return saved.id
    }

    const id = EnvironmentId.make(crypto.randomUUID())

    yield* sql`INSERT INTO environment_identity (singleton, id) VALUES (1, ${id})`

    return id
  }).pipe(sql.withTransaction)

export const loadEnvironmentId = (database: string) =>
  Effect.flatMap(SqlClient.SqlClient, initialize).pipe(
    Effect.provide(threadDatabaseWriter(database)),
  )
