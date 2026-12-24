import { MemoryReader } from '@harness/agent-loop/context-memory'
import { serverDatabase, threadDatabaseReader } from '@harness/agent-loop/thread-database'
import type { ThreadId } from '@harness/contracts/ids'
import { Effect, Layer } from 'effect'
import { SqlClient } from 'effect/sql'

import { visibleMemory } from './memory-views.ts'

export const readThreadMemory = (sql: SqlClient.SqlClient, id: ThreadId) =>
  visibleMemory(sql, id).pipe(Effect.orElseSucceed(() => undefined))

export const memoryReader = (filename: string) =>
  Layer.succeed(MemoryReader, (caller) =>
    Effect.flatMap(serverDatabase(filename), (active) =>
      active
        ? readThreadMemory(active.reader, caller)
        : Effect.flatMap(SqlClient.SqlClient, (sql) => readThreadMemory(sql, caller)).pipe(
            Effect.provide(threadDatabaseReader(filename)),
          ),
    ).pipe(Effect.orElseSucceed(() => undefined)),
  )
