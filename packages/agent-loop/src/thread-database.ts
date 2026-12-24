import { BunFileSystem } from '@effect/platform-bun'
import { SqliteClient } from '@effect/sql-sqlite-bun'
import type { ThreadId } from '@harness/contracts/ids'
import { Context, Effect, Layer, LayerMap, Option, Semaphore } from 'effect'
import { Reactivity } from 'effect/reactivity'
import { SqlClient } from 'effect/sql'

import { canonicalDatabase } from './database-path.ts'
import { databasePool } from './database-pool.ts'
import type { StartDatabaseWorker } from './database-pool.ts'
import type { TaskProgressRow } from './database-protocol.ts'
import { batchThreadLookup } from './database-statements.ts'
import { decodeTaskProgress } from './open-task-runs.ts'
import { ThreadReadPolicy } from './reader-admission.ts'
import { admittedThread, AdmittedSchema, AdmittedTail } from './thread-admission.ts'
import type { AdmissionQuestions } from './thread-admission.ts'
import { makeThreadHistoryCache } from './thread-history-cache.ts'
import { makeLogSearch } from './thread-log.ts'
import { matchesJournalCoverage, workspaceChanges } from './workspace-change-journal.ts'
import type { JournalCoverage } from './workspace-change-journal.ts'

export { batchThreadLookup }

export { canonicalDatabase } from './database-path.ts'

export { workspaceListRow } from './database-protocol.ts'

export { ReaderPriority } from './reader-admission.ts'

export { ThreadReadPolicy }

export { AdmittedSchema, AdmittedTail }

export { withoutTail } from './thread-admission.ts'

export { savedThreadSql } from './thread-admission-query.ts'

export type { SavedThreadRow } from './database-protocol.ts'

export type { AdmissionQuestions }

export type {
  WorkspaceSnapshotData,
  WorkspaceStartRow,
  WorkspaceThreadRow,
} from './database-protocol.ts'

const decodeOptionalTaskProgress = (result: ReadonlyArray<TaskProgressRow> | null) =>
  result === null ? Effect.succeed(null) : decodeTaskProgress(result)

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

const eventSchema = (
  reader: SqlClient.SqlClient,
  writer: SqlClient.SqlClient,
  read: Effect.Success<ReturnType<typeof databasePool>>['admitThread'],
) => {
  const guard = Semaphore.makeUnsafe(1)
  let verified: JournalCoverage | undefined

  const ensure = Effect.fnUntraced(function* <E>(
    inspect: Effect.Effect<JournalCoverage | null, E>,
  ) {
    let prior = verified

    if (prior && (yield* AdmittedSchema) === prior) {
      return
    }

    if (prior && (yield* matchesJournalCoverage(reader, prior).pipe(batchThreadLookup))) {
      return
    }

    if (
      Option.isSome(yield* Effect.serviceOption(writer.transactionService)) ||
      Option.isSome(yield* Effect.serviceOption(reader.transactionService))
    ) {
      return yield* Effect.asVoid(inspect)
    }

    while (true) {
      const published = yield* guard.withPermit(
        Effect.gen(function* () {
          if (verified && verified !== prior) {
            return verified
          }

          verified = (yield* inspect) ?? undefined

          return undefined
        }),
      )

      if (!published) {
        return
      }

      const valid = yield* matchesJournalCoverage(reader, published).pipe(
        Effect.updateService(
          ThreadReadPolicy,
          (policy) => () => (policy() === 'Command' ? 'Command' : 'Wait'),
        ),
      )

      if (valid) {
        return
      }

      prior = published
    }
  })

  const admit = (threadId: ThreadId, questions: AdmissionQuestions) =>
    Effect.suspend(() => {
      const known = verified

      if (!known) {
        return Effect.succeed(undefined)
      }

      const { inputId, after, titles, quota } = questions

      return read({
        threadId,
        sources: known.signature,
        schema: known.version,
        receipt: inputId === undefined ? undefined : JSON.stringify(inputId),
        after,
        titles,
        quota,
      }).pipe(Effect.map((rows) => rows && admittedThread(threadId, questions, rows, known)))
    }).pipe(
      Effect.catchIf(
        ({ reason }) => reason._tag === 'UnknownError',
        () => Effect.succeed(undefined),
      ),
    )

  return { ensure, admit }
}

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

  const writer = yield* databasePool(filename, false, start, ({ threadId, events }, result) => {
    if (events.length === 0) {
      return
    }

    if (!result.staged) {
      histories.record(threadId, result)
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

    scheduleCheckpoint(threadId)
  })

  yield* writer.sql`SELECT 1 FROM sqlite_schema LIMIT 1`

  const reader = yield* databasePool(filename, true, start)
  const histories = yield* makeThreadHistoryCache(reader.sql)
  const scheduleCheckpoint = yield* histories.startCheckpointWriter(writer.sql)
  const { ensure, admit } = eventSchema(reader.sql, writer.sql, reader.admitThread)

  return {
    filename,
    writer,
    reader: reader.sql,
    readerIdle: reader.idle,
    monitor: reader.monitor,
    trackVersions: reader.trackVersions,
    history: histories,
    search: yield* makeLogSearch,
    taskProgress: (threads: ReadonlyArray<ThreadId> | null) =>
      Effect.flatMap(reader.taskProgress(threads), decodeOptionalTaskProgress),
    workspaceSnapshot: reader.workspaceSnapshot,
    workspaceChanges: workspaceChanges(reader.sql),
    ensureEventSchema: ensure,
    admitThread: admit,
    subscribeTasks: (notify: () => void) => subscribe(tasks, notify),
    notifyHistory: (id: ThreadId) => changes.invalidateUnsafe(historyKeys(id)),
    subscribeHistory: (id: ThreadId | undefined, notify: () => void) =>
      id === undefined
        ? subscribe(history, notify)
        : Effect.andThen(subscribe(thread(id), notify), histories.watch(id)),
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
