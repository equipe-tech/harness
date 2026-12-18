import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { SqliteClient } from '@effect/sql-sqlite-bun'
import type { ThreadId } from '@harness/contracts/ids'
import { Context, Effect, FileSystem, Layer, LayerMap, Option } from 'effect'
import { Reactivity } from 'effect/reactivity'
import { SqlClient } from 'effect/sql'

import { databasePool } from './database-pool.ts'
import type { StartDatabaseWorker } from './database-pool.ts'
import type { TaskProgressRow } from './database-protocol.ts'
import { decodeTaskProgress } from './open-task-runs.ts'
import { makeThreadHistoryCache } from './thread-history-cache.ts'
import { workspaceChanges, workspaceJournalReady } from './workspace-change-journal.ts'

export { workspaceListRow } from './database-protocol.ts'

export { ReaderPriority, ThreadReadPolicy } from './reader-admission.ts'

export type {
  WorkspaceSnapshotData,
  WorkspaceStartRow,
  WorkspaceThreadRow,
} from './database-protocol.ts'

const decodeOptionalTaskProgress = (result: ReadonlyArray<TaskProgressRow> | null) =>
  result === null ? Effect.succeed(null) : decodeTaskProgress(result)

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
  const changes = yield* Reactivity.make
  const tasks = 'open-task-runs'
  const history = 'thread-history'
  const thread = (id: ThreadId) => `${history}:${id}`
  const historyKeys = (id: ThreadId) => [history, thread(id)]

  const subscribe = (key: string, notify: () => void) =>
    Effect.acquireRelease(
      Effect.sync(() => changes.registerUnsafe([key], notify)),
      (unsubscribe) => Effect.sync(unsubscribe),
    )

  const writer = yield* databasePool(filename, false, start, ({ threadId, events }) => {
    if (events.length === 0) {
      return
    }

    const keys = historyKeys(threadId)

    if (
      events.some(
        ({ _tag }) =>
          _tag === 'TaskDelegated' ||
          _tag === 'WorkerMessaged' ||
          _tag === 'TaskAsked' ||
          _tag === 'TaskFinished' ||
          _tag === 'QuestionAsked',
      )
    ) {
      keys.push(tasks)
    }

    changes.invalidateUnsafe(keys)
  })

  yield* writer.sql`SELECT 1 FROM sqlite_schema LIMIT 1`

  const reader = yield* databasePool(filename, true, start)

  let verifiedSchemaVersion: number | null = null

  return {
    filename,
    writer,
    reader: reader.sql,
    monitor: reader.monitor,
    history: makeThreadHistoryCache(reader.sql),
    taskProgress: (threads: ReadonlyArray<ThreadId> | null) =>
      Effect.flatMap(reader.taskProgress(threads), decodeOptionalTaskProgress),
    workspaceSnapshot: reader.workspaceSnapshot,
    workspaceChanges: workspaceChanges(reader.sql),
    isEventSchemaReady: (version: number | undefined) =>
      verifiedSchemaVersion === version ? workspaceJournalReady(reader.sql) : Effect.succeed(false),
    markEventSchemaReady: (version: number) => {
      verifiedSchemaVersion = version
    },
    subscribeTasks: (notify: () => void) => subscribe(tasks, notify),
    notifyHistory: (id: ThreadId) => changes.invalidateUnsafe(historyKeys(id)),
    subscribeHistory: (id: ThreadId | undefined, notify: () => void) =>
      subscribe(id === undefined ? history : thread(id), notify),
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
