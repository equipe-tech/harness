import { MemoryReader } from '@harness/agent-loop/context-memory'
import { threadDatabaseReader } from '@harness/agent-loop/thread-database'
import { Effect, Layer } from 'effect'
import { SqlClient } from 'effect/sql'

import { visibleMemory } from './memory-views.ts'

export const memoryReader = (filename: string) =>
  Layer.succeed(MemoryReader, (caller) =>
    Effect.flatMap(SqlClient.SqlClient, (sql) =>
      sql.withTransaction(visibleMemory(sql, caller)),
    ).pipe(
      Effect.provide(threadDatabaseReader(filename)),
      Effect.catch(() => Effect.succeed(undefined)),
    ),
  )
