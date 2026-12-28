import { MemoryReader } from '@harness/agent-loop/context-memory'
import { serverDatabase, threadDatabaseReader } from '@harness/agent-loop/thread-database'
import type { ThreadId } from '@harness/contracts/ids'
import { Effect, Layer, Option } from 'effect'
import { SqlClient } from 'effect/sql'

import { visibleMemory, visibleMemorySnapshot } from './memory-views.ts'

type EventDatabase = NonNullable<Effect.Success<ReturnType<typeof serverDatabase>>>

type VisibleMemory = Effect.Success<ReturnType<typeof visibleMemory>>

const memoryCacheLimit = 256

const residentMemoryCache = new WeakMap<
  EventDatabase,
  { generation: number; readonly entries: Map<ThreadId, VisibleMemory> }
>()

const cacheFor = (database: EventDatabase, generation: number) => {
  const existing = residentMemoryCache.get(database)

  if (existing) {
    if (existing.generation !== generation) {
      existing.entries.clear()

      existing.generation = generation
    }

    return existing
  }

  const created = { generation, entries: new Map<ThreadId, VisibleMemory>() }

  residentMemoryCache.set(database, created)

  return created
}

const readResidentMemory = Effect.fnUntraced(function* (database: EventDatabase, caller: ThreadId) {
  const inTransaction = Option.isSome(
    yield* Effect.serviceOption(database.reader.transactionService),
  )

  const generation = inTransaction ? undefined : database.residentGeneration()

  if (generation !== undefined) {
    const cache = cacheFor(database, generation)

    if (cache.entries.has(caller)) {
      const hit = cache.entries.get(caller)

      cache.entries.delete(caller)

      cache.entries.set(caller, hit)

      return hit
    }
  }

  const { value, cacheable } = yield* visibleMemorySnapshot(database.reader, caller).pipe(
    Effect.orElseSucceed(() => ({ value: undefined, cacheable: false })),
  )

  if (generation !== undefined && cacheable && database.residentGeneration() === generation) {
    const cache = cacheFor(database, generation)

    if (!cache.entries.has(caller) && cache.entries.size >= memoryCacheLimit) {
      const oldest = cache.entries.keys().next().value

      if (oldest !== undefined) {
        cache.entries.delete(oldest)
      }
    }

    cache.entries.delete(caller)

    cache.entries.set(caller, value)
  }

  return value
})

export const readThreadMemory = (sql: SqlClient.SqlClient, id: ThreadId) =>
  visibleMemory(sql, id).pipe(Effect.orElseSucceed(() => undefined))

export const memoryReader = (filename: string) =>
  Layer.succeed(MemoryReader, (caller) =>
    Effect.flatMap(serverDatabase(filename), (database) =>
      database
        ? readResidentMemory(database, caller)
        : Effect.flatMap(SqlClient.SqlClient, (sql) => readThreadMemory(sql, caller)).pipe(
            Effect.provide(threadDatabaseReader(filename)),
          ),
    ).pipe(Effect.catch(() => Effect.succeed(undefined))),
  )
