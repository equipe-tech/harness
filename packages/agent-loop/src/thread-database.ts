import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { SqliteClient } from '@effect/sql-sqlite-bun'
import { Context, Effect, FileSystem, Layer, LayerMap, Option } from 'effect'
import { Reactivity } from 'effect/reactivity'
import { SqlClient } from 'effect/sql'

import { databasePool } from './database-pool.ts'
import type { StartDatabaseWorker } from './database-pool.ts'

export const canonicalDatabase = (
  filename: string,
): Effect.Effect<string, never, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const parent = dirname(filename)

    return yield* fs.realPath(filename).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === 'NotFound' && parent !== filename,
        () =>
          Effect.gen(function* () {
            const directory = yield* canonicalDatabase(parent)

            return yield* fs.readLink(filename).pipe(
              Effect.flatMap((target) =>
                canonicalDatabase(isAbsolute(target) ? target : `${directory}${sep}${target}`),
              ),
              Effect.orElseSucceed(() => join(directory, basename(filename))),
            )
          }),
      ),
      Effect.orElseSucceed(() => resolve(filename)),
    )
  })

class ThreadDatabaseWriters extends LayerMap.Service<ThreadDatabaseWriters>()(
  '@harness/agent-loop/ThreadDatabaseWriters',
  { lookup: (filename: string) => SqliteClient.layer({ filename }) },
) {}

const processMemo = Layer.makeMemoMapUnsafe()

const processWriters = Layer.fromBuild((_, scope) =>
  Layer.buildWithMemoMap(ThreadDatabaseWriters.layer, processMemo, scope),
)

const inlineWriter = (filename: string) =>
  filename === ':memory:' || filename === '' || filename.startsWith('file:')
    ? SqliteClient.layer({ filename })
    : Layer.unwrap(canonicalDatabase(filename).pipe(Effect.map(ThreadDatabaseWriters.get))).pipe(
        Layer.provide([processWriters, BunFileSystem.layer]),
      )

const openServerDatabase = Effect.fnUntraced(function* (
  filename: string,
  start?: StartDatabaseWorker,
) {
  const writer = yield* databasePool(filename, false, start)

  yield* writer.sql`SELECT 1 FROM sqlite_schema LIMIT 1`

  const reader = yield* databasePool(filename, true, start)

  const changes = yield* Reactivity.Reactivity
  const tasks = ['open-task-runs']

  return {
    filename,
    writer,
    reader: reader.sql,
    taskProgress: reader.taskProgress,
    tasksCommitted: changes.invalidate(tasks),
    subscribeTasks: (notify: () => void) =>
      Effect.acquireRelease(
        Effect.sync(() => changes.registerUnsafe(tasks, notify)),
        (unsubscribe) => Effect.sync(unsubscribe),
      ),
  }
})

class ServerDatabase extends Context.Service<
  ServerDatabase,
  Effect.Success<ReturnType<typeof openServerDatabase>>
>()('@harness/agent-loop/ServerDatabase') {}

export const threadDatabaseWorkers = (filename: string, start?: StartDatabaseWorker) =>
  Layer.effect(ServerDatabase, openServerDatabase(filename, start)).pipe(
    Layer.provide(Reactivity.layer),
  )

export const serverDatabase = (filename: string) =>
  Effect.gen(function* () {
    const active = yield* Effect.serviceOption(ServerDatabase)

    if (Option.isNone(active)) {
      return undefined
    }

    if (filename === active.value.filename) {
      return active.value
    }

    const actual = yield* canonicalDatabase(filename).pipe(Effect.provide(BunFileSystem.layer))

    return actual === active.value.filename ? active.value : undefined
  })

export const threadDatabaseWriter = (filename: string) =>
  Layer.unwrap(
    Effect.map(serverDatabase(filename), (active) =>
      active ? Layer.succeed(SqlClient.SqlClient, active.writer.sql) : inlineWriter(filename),
    ),
  )

export const threadDatabaseReader = (filename: string) =>
  Layer.unwrap(
    Effect.map(serverDatabase(filename), (active) =>
      active
        ? Layer.succeed(SqlClient.SqlClient, active.reader)
        : SqliteClient.layer({ filename, readonly: true, busyTimeout: '250 millis' }),
    ),
  )
