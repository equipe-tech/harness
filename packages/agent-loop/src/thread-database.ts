import { Database } from 'bun:sqlite'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { SqliteClient } from '@effect/sql-sqlite-bun'
import type { ThreadId } from '@harness/contracts/ids'
import { Context, Effect, FileSystem, Layer, LayerMap, Option } from 'effect'
import { Reactivity } from 'effect/reactivity'
import { SqlClient } from 'effect/sql'

import { databasePool } from './database-pool.ts'
import type { StartDatabaseWorker } from './database-pool.ts'
import type { TaskProgressRow, WorkspaceSnapshotData } from './database-protocol.ts'
import { decodeTaskProgress } from './open-task-runs.ts'

export type {
  WorkspaceSnapshotData,
  WorkspaceStartRow,
  WorkspaceThreadRow,
} from './database-protocol.ts'

export type DatabaseStamp = {
  readonly dataVersion: number
  readonly schemaVersion: number
}

const sameStamp = (a: DatabaseStamp | null, b: DatabaseStamp | null): boolean =>
  a !== null && b !== null && a.dataVersion === b.dataVersion && a.schemaVersion === b.schemaVersion

const decodeOptionalTaskProgress = (result: ReadonlyArray<TaskProgressRow> | null) =>
  result === null ? Effect.succeed(null) : decodeTaskProgress(result)

const openVersionProbe = (filename: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      try {
        const db = new Database(filename, { readonly: true })

        db.run('PRAGMA busy_timeout = 0')

        const dataQuery = db.query<{ readonly data_version: number }, []>('PRAGMA data_version')

        const schemaQuery = db.query<{ readonly schema_version: number }, []>(
          'PRAGMA schema_version',
        )

        return {
          db,
          stamp: (): DatabaseStamp | null => {
            try {
              const data = dataQuery.get()
              const schema = schemaQuery.get()

              return data !== null && schema !== null
                ? { dataVersion: data.data_version, schemaVersion: schema.schema_version }
                : null
            } catch {
              return null
            }
          },
        }
      } catch {
        return null
      }
    }),
    (probe) =>
      Effect.sync(() => {
        probe?.db.close()
      }),
  )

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
  const probe = yield* openVersionProbe(filename)

  const changes = yield* Reactivity.Reactivity
  const tasks = ['open-task-runs']

  const stamp = (): DatabaseStamp | null => probe?.stamp() ?? null

  let cachedOpenTasks: {
    readonly stamp: DatabaseStamp
    readonly value: ReadonlyArray<TaskProgressRow>
  } | null = null

  let cachedSnapshot: {
    readonly stamp: DatabaseStamp
    readonly value: WorkspaceSnapshotData
  } | null = null

  let verifiedSchemaVersion: number | null = null

  const taskProgress = (threads: ReadonlyArray<ThreadId> | null) => {
    if (threads !== null) {
      return Effect.flatMap(reader.taskProgress(threads), decodeOptionalTaskProgress)
    }

    const before = stamp()

    if (before !== null && cachedOpenTasks !== null && sameStamp(before, cachedOpenTasks.stamp)) {
      return Effect.succeed(cachedOpenTasks.value)
    }

    return Effect.flatMap(reader.taskProgress(null), (result) =>
      Effect.map(decodeOptionalTaskProgress(result), (decoded) => {
        if (decoded !== null && before !== null && sameStamp(before, stamp())) {
          cachedOpenTasks = { stamp: before, value: decoded }
        }

        return decoded
      }),
    )
  }

  const workspaceSnapshot = () => {
    const before = stamp()

    if (before !== null && cachedSnapshot !== null && sameStamp(before, cachedSnapshot.stamp)) {
      return Effect.succeed(cachedSnapshot.value)
    }

    return Effect.map(reader.workspaceSnapshot(), (result) => {
      if (result !== null && before !== null && sameStamp(before, stamp())) {
        cachedSnapshot = { stamp: before, value: result }
      }

      return result
    })
  }

  return {
    filename,
    writer,
    reader: reader.sql,
    stamp,
    sameStamp,
    taskProgress,
    workspaceSnapshot,
    isEventSchemaReady: () => {
      const current = stamp()

      return current !== null && verifiedSchemaVersion === current.schemaVersion
    },
    markEventSchemaReady: () => {
      const current = stamp()

      if (current !== null) {
        verifiedSchemaVersion = current.schemaVersion
      }
    },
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
  Effect.flatMap(Effect.serviceOption(ServerDatabase), (active) => {
    if (Option.isNone(active)) {
      return Effect.succeed(undefined)
    }

    if (filename === active.value.filename) {
      return Effect.succeed(active.value)
    }

    return canonicalDatabase(filename).pipe(
      Effect.provide(BunFileSystem.layer),
      Effect.map((actual) => (actual === active.value.filename ? active.value : undefined)),
    )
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
