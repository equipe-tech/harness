import { BunFileSystem } from '@effect/platform-bun'
import { SqliteClient } from '@effect/sql-sqlite-bun'
import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Context, Effect, Layer, LayerMap, Option, Semaphore } from 'effect'
import { Reactivity } from 'effect/reactivity'
import { SqlClient } from 'effect/sql'
import type { Statement } from 'effect/sql'

import { canonicalDatabase } from './database-path.ts'
import { databasePool } from './database-pool.ts'
import type { StartDatabaseWorker } from './database-pool.ts'
import type { AppendInput, TaskProgressRow } from './database-protocol.ts'
import { batchThreadLookup, WriterOperation } from './database-statements.ts'
import { decodeTaskProgress } from './open-task-runs.ts'
import { ThreadReadPolicy } from './reader-admission.ts'
import { makeResidentHistory } from './resident-history.ts'
import type { ResidentHistory } from './resident-history.ts'
import { makeThreadHistoryCache, retainedCharacters } from './thread-history-cache.ts'
import { makeLogSearch } from './thread-log.ts'
import { ThreadStoreError } from './thread-store-error.ts'
import { checkJournalCoverage, workspaceChanges } from './workspace-change-journal.ts'
import type { JournalCoverage } from './workspace-change-journal.ts'

export { batchThreadLookup, WriterOperation }

export { ReaderPriority } from './reader-admission.ts'

export { ThreadReadPolicy }

export type { WorkspaceSnapshotData, WorkspaceThreadRow } from './database-protocol.ts'

const decodeOptionalTaskProgress = (result: ReadonlyArray<TaskProgressRow> | null) =>
  result === null ? Effect.succeed(null) : decodeTaskProgress(result)

const isTaskEvent = ({ _tag }: AppendInput['events'][number]) =>
  _tag === 'TaskDelegated' ||
  _tag === 'WorkerMessaged' ||
  _tag === 'TaskAsked' ||
  _tag === 'TaskFinished' ||
  _tag === 'QuestionAsked'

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
  resident: ResidentHistory | undefined,
) => {
  const guard = Semaphore.makeUnsafe(1)
  let verified: JournalCoverage | undefined

  const check = Effect.fnUntraced(function* (prior: JournalCoverage, probe?: Statement.Fragment) {
    const ticket = resident?.coverage()
    const current = yield* checkJournalCoverage(reader, prior, probe)

    if (
      ticket &&
      current &&
      Option.isNone(yield* Effect.serviceOption(reader.transactionService))
    ) {
      ticket.verified = true
    }

    return current
  })

  const repair = Effect.fnUntraced(function* <E>(
    inspect: Effect.Effect<JournalCoverage | null, E>,
    observed: JournalCoverage | undefined,
  ) {
    if (
      Option.isSome(yield* Effect.serviceOption(writer.transactionService)) ||
      Option.isSome(yield* Effect.serviceOption(reader.transactionService))
    ) {
      return yield* Effect.asVoid(inspect)
    }

    let prior = observed

    while (true) {
      const published = yield* guard.withPermit(
        Effect.gen(function* () {
          if (verified && verified !== prior) {
            return verified
          }

          const ticket = resident?.coverage()

          verified = (yield* inspect) ?? undefined

          if (ticket && verified) {
            ticket.verified = true

            if (ticket !== resident?.coverage()) {
              return verified
            }
          }

          return undefined
        }),
      )

      if (!published) {
        return
      }

      const valid = yield* check(published).pipe(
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

  return Effect.fnUntraced(function* <E, A = never>(
    inspect: Effect.Effect<JournalCoverage | null, E>,
    lookup?: { readonly probe: Statement.Fragment; readonly value: A },
  ) {
    const prior = verified

    if (prior) {
      const current = yield* check(prior, lookup?.probe).pipe(batchThreadLookup)

      if (current) {
        return current.confirmed === 1 ? lookup?.value : undefined
      }
    }

    yield* repair(inspect, prior)
  })
}

const openServerDatabase = Effect.fnUntraced(function* (
  filename: string,
  start?: StartDatabaseWorker,
  projectionIntervalMs?: number,
  mode: 'Durable' | 'Resident' = 'Durable',
) {
  const resident = mode === 'Resident' ? yield* makeResidentHistory(retainedCharacters) : undefined
  const changes = yield* Reactivity.make
  const tasks = 'open-task-runs'
  const history = 'thread-history'
  const thread = (id: ThreadId) => `${history}:${id}`
  const historyKeys = (id: ThreadId) => [history, thread(id)]
  const watchers = new Map<string, number>()

  const subscribe = (key: string, notify: () => void) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        watchers.set(key, (watchers.get(key) ?? 0) + 1)

        return changes.registerUnsafe([key], notify)
      }),
      (unsubscribe) =>
        Effect.sync(() => {
          const remaining = (watchers.get(key) ?? 1) - 1

          if (remaining > 0) {
            watchers.set(key, remaining)
          } else {
            watchers.delete(key)
          }

          unsubscribe()
        }),
    )

  const invalidateSubscribed = (keys: ReadonlyArray<string>) => {
    if (watchers.size === 0) {
      return
    }

    const active = keys.filter((key) => watchers.has(key))

    if (active.length > 0) {
      changes.invalidateUnsafe(active)
    }
  }

  const invalidateCommitted = ({ threadId, events }: AppendInput) => {
    const keys: Array<string> = []

    if (watchers.has(history)) {
      keys.push(history)
    }

    const threadKey = thread(threadId)

    if (watchers.has(threadKey)) {
      keys.push(threadKey)
    }

    if (watchers.has(tasks) && events.some(isTaskEvent)) {
      keys.push(tasks)
    }

    if (keys.length > 0) {
      changes.invalidateUnsafe(keys)
    }
  }

  const committed = (input: AppendInput) => {
    if (input.events.length === 0) {
      return
    }

    if (watchers.size > 0) {
      invalidateCommitted(input)
    }

    if (!resident) {
      scheduleCheckpoint(input.threadId)
    }
  }

  const writer = yield* databasePool(
    filename,
    false,
    start,
    committed,
    undefined,
    resident?.activity,
  )

  yield* writer.sql`SELECT 1 FROM sqlite_schema LIMIT 1`

  const reader = yield* databasePool(filename, true, start, undefined, projectionIntervalMs)
  const histories = yield* makeThreadHistoryCache(reader.sql, retainedCharacters, resident)
  const scheduleCheckpoint = yield* histories.startCheckpointWriter(writer.sql)

  const append = Effect.fnUntraced(function* (input: AppendInput) {
    const result = resident
      ? yield* resident.append(input, writer.append)
      : yield* writer.append(input)

    if (result._tag === 'Superseded') {
      return []
    }

    if (resident) {
      scheduleCheckpoint(input.threadId)
    }

    return result.receipts
  })

  return {
    filename,
    writer: { ...writer, append },
    reader: reader.sql,
    monitor: reader.monitor,
    trackVersions: reader.trackVersions,
    history: histories,
    readBackgroundWaits: <A, E>(id: ThreadId, read: () => Effect.Effect<ReadonlyArray<A>, E>) =>
      resident
        ? Effect.flatMap(Effect.serviceOption(reader.sql.transactionService), (transaction) =>
            Option.isSome(transaction) ? read() : resident.readWaits(id, read),
          )
        : read(),
    residentGeneration: () => resident?.stateGeneration(),
    search: yield* makeLogSearch,
    taskProgress: (threads: ReadonlyArray<ThreadId> | null) =>
      Effect.flatMap(reader.taskProgress(threads), decodeOptionalTaskProgress),
    workspaceSnapshot: reader.workspaceSnapshot,
    workspaceChanges: workspaceChanges(reader.sql),
    ensureEventSchema: eventSchema(reader.sql, writer.sql, resident),
    subscribeTasks: (notify: () => void) => subscribe(tasks, notify),
    notifyHistory: (id: ThreadId) => invalidateSubscribed(historyKeys(id)),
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

export const threadDatabaseWorkers = (
  filename: string,
  start?: StartDatabaseWorker,
  projectionIntervalMs?: number,
  mode: 'Durable' | 'Resident' = 'Durable',
) =>
  Layer.effect(
    ServerDatabase,
    openServerDatabase(filename, start, projectionIntervalMs, mode),
  ).pipe(Layer.provide(Reactivity.layer))

export const residentDatabaseWorkers = (filename: string, start?: StartDatabaseWorker) =>
  threadDatabaseWorkers(filename, start, undefined, 'Resident')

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

export class ThreadHistories extends Context.Service<
  ThreadHistories,
  {
    readonly read: (id: ThreadId) => Effect.Effect<ReadonlyArray<ThreadEvent>, ThreadStoreError>
  }
>()('@harness/agent-loop/ThreadHistories') {
  static readonly saved = (filename: string) =>
    Layer.effect(
      ThreadHistories,
      Effect.gen(function* () {
        const active = yield* serverDatabase(filename)

        const history = active
          ? active.history
          : yield* makeThreadHistoryCache(yield* SqlClient.SqlClient)

        return ThreadHistories.of({
          read: (id) =>
            Effect.mapError(
              history.read(id),
              (cause) => new ThreadStoreError({ operation: 'read', cause }),
            ),
        })
      }),
    ).pipe(Layer.provide(threadDatabaseReader(filename)))
}
