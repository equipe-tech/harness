import { InputId, ThreadId } from '@harness/contracts/ids'
import type { RunId } from '@harness/contracts/ids'
import { historyWriteSpan } from '@harness/contracts/server-trace'
import { RecordedAt } from '@harness/contracts/thread-event'
import type { RunFailure, ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { Array as Arr, Context, Effect, Function, Layer, Predicate, Schema } from 'effect'
import { SqlClient, SqlSchema } from 'effect/sql'

import {
  changedWaitsSql,
  roomWakeRefundSql,
  roomWatchClaimSql,
  roomWatchRefundSql,
  savedWaits,
} from './background-waits.ts'
import type { SavedWait } from './background-waits.ts'
import { storedCells } from './cell-persistence.ts'
import type { CellPersistence } from './cell-persistence.ts'
import { coordinationCheck } from './coordination-append.ts'
import type { AppendGuard } from './database-protocol.ts'
import { openEventDatabase } from './event-schema.ts'
import { eventWriter } from './event-writer.ts'
import { besideNotices, receiptSource } from './input-receipt.ts'
import { projectedTasks, taskProgress } from './open-task-runs.ts'
import { wakesOnOutcome } from './outcome-wakes.ts'
import { awaitedRequests } from './request-waits.ts'
import { loadEvidence, saveOutput } from './retained-output.ts'
import type { RetainedOutput } from './retained-output.ts'
import { roomDeliveryMember } from './room-deliveries.ts'
import { makeLogLookup } from './saved-search.ts'
import { readHistoryRows, readSavedHistory } from './saved-thread-history.ts'
import type { SavedRow } from './saved-thread-history.ts'
import { makeLogReader, readEventSources } from './saved-thread-log.ts'
import {
  batchThreadLookup,
  ReaderPriority,
  serverDatabase,
  threadDatabaseReader,
} from './thread-database.ts'
import { assistantText, lifecycleEvent, receiptEvent } from './thread-event-filters.ts'
import { makeLogSearch } from './thread-log.ts'
import { isReaderAdmissionFailure, ThreadStoreError } from './thread-store-error.ts'
import { toolFailureOr } from './tool-registry.ts'
import type { ToolFailure } from './tool-registry.ts'
import { roomGuardBindings, roomGuardSql, unreadRoomPosts } from './unread-room-posts.ts'
import type { UnreadRoomPosts } from './unread-room-posts.ts'

export {
  boardWaitIndex,
  workspaceWaitIndex,
  workspaceWaitSequences,
} from './workspace-thread-waits.ts'

export { activateLifecycle, installLifecycleEvents } from './thread-lifecycle-events.ts'

export {
  deliverySettlement,
  receiptEvent,
  requestedEvent,
  settlementEvents,
} from './thread-event-filters.ts'

export { latestThreadAccount } from './event-schema.ts'

export { isReaderAdmissionFailure, ThreadStoreError }

export { lifecycleEvent, readHistoryRows, readSavedHistory }

export type { SavedRow }

export { collectLog } from './thread-log.ts'

export { readRunInputs } from './run-input-events.ts'

export { referencesInRun } from './run-references.ts'

export { readSavedLog } from './saved-thread-log.ts'

export type { LogAccess } from './log-access.ts'

export { inaccessible } from './log-access.ts'

const readError = (cause: unknown) => new ThreadStoreError({ operation: 'read', cause })

const appendError = (cause: unknown) => new ThreadStoreError({ operation: 'append', cause })

export class ThreadStore extends Context.Service<
  ThreadStore,
  CellPersistence & {
    readonly evidence: (
      threadId: ThreadId,
      events: ReadonlyArray<ThreadEvent>,
      from?: number,
      through?: number,
    ) => Effect.Effect<ReadonlyArray<ThreadEvent>, ToolFailure>
    readonly searchLog: ReturnType<typeof makeLogLookup>
    readonly readLog: ReturnType<typeof makeLogReader>
    readonly append: (
      threadId: ThreadId,
      event: ThreadEventData,
      output?: RetainedOutput,
    ) => Effect.Effect<ThreadEvent, ThreadStoreError>
    readonly appendBatch: (
      threadId: ThreadId,
      events: ReadonlyArray<ThreadEventData>,
      lastOutput?: RetainedOutput,
      unless?: AppendGuard,
    ) => Effect.Effect<ReadonlyArray<ThreadEvent>, ThreadStoreError>
    readonly acknowledgeWait: (
      threadId: ThreadId,
      id: number,
    ) => Effect.Effect<void, ThreadStoreError>
    readonly backgroundWaits: (
      threadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<SavedWait>, ThreadStoreError>
    readonly awaitedRequests: (
      threadId: ThreadId,
    ) => Effect.Effect<ReadonlySet<InputId>, ThreadStoreError>
    readonly wakesOnOutcome: (threadId: ThreadId) => Effect.Effect<boolean, ThreadStoreError>
    readonly unreadRoomPosts: (
      threadId: ThreadId,
    ) => Effect.Effect<UnreadRoomPosts | undefined, ThreadStoreError>
    readonly stoppedSince: (
      threadId: ThreadId,
      since: number,
    ) => Effect.Effect<boolean, ThreadStoreError>
    readonly read: (
      threadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<ThreadEvent>, ThreadStoreError>
    readonly readForSequence: (
      threadId: ThreadId,
      sequence: number,
    ) => Effect.Effect<ReadonlyArray<ThreadEvent>, ThreadStoreError>
    readonly readForFollow: (
      threadId: ThreadId,
      after: number,
    ) => Effect.Effect<ReadonlyArray<ThreadEvent>, ThreadStoreError>
    readonly readForRun: (
      threadId: ThreadId,
      inputId?: InputId,
    ) => Effect.Effect<ReadonlyArray<ThreadEvent>, ThreadStoreError>
  }
>()('@harness/agent-loop/ThreadStore') {
  static readonly sqlite = (filename: string) => sqliteStore(filename)

  static readonly savedAssistantReference = (
    filename: string,
    threadId: ThreadId,
    variants: Arr.NonEmptyReadonlyArray<string>,
    matches: (text: string) => boolean,
  ) =>
    Effect.gen(function* () {
      const { sql } = yield* openEventDatabase(filename)

      const candidates = Arr.dedupe(variants).map(
        (value) => sql`instr(json_extract(payload, '$.item.text'), ${value}) > 0`,
      )

      const select = SqlSchema.findAll({
        Request: ThreadId,
        Result: Schema.Struct({
          text: Schema.String,
          startedAt: RecordedAt,
          recordedAt: RecordedAt,
        }),
        execute: (id) => sql`
          SELECT json_extract(payload, '$.item.text') AS text, recorded_at AS recordedAt,
            (SELECT recorded_at FROM thread_events WHERE thread_id = ${id} AND sequence = 1) AS startedAt
          FROM thread_events INDEXED BY thread_events_assistant_text
          WHERE thread_id = ${id} AND ${assistantText(sql)} AND ${sql.or(candidates)}
          ORDER BY sequence DESC
        `,
      })

      return Arr.findFirst(yield* select(threadId), ({ text }) => matches(text))
    }).pipe(Effect.scoped, Effect.mapError(readError))
}

const migrateTaskProjection = (filename: string) =>
  openEventDatabase(filename).pipe(
    Effect.as(true),
    Effect.scoped,
    Effect.catchIf(
      ({ reason }) =>
        Predicate.hasProperty(reason.cause, 'code') && reason.cause.code === 'SQLITE_READONLY',
      () => Effect.succeed(false),
    ),
  )

const readTaskEvents = (filename: string, threads: ReadonlyArray<ThreadId> | null) =>
  Effect.flatMap(serverDatabase(filename), (database) => {
    if (database !== undefined) {
      return Effect.flatMap(database.taskProgress(threads), (saved) =>
        saved !== null
          ? Effect.succeed(saved)
          : Effect.flatMap(migrateTaskProjection(filename), (projected) =>
              taskProgress(database.reader, threads, projected),
            ),
      )
    }

    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const saved = yield* projectedTasks(sql, threads)

      if (saved !== null) {
        return saved
      }

      return yield* taskProgress(sql, threads, yield* migrateTaskProjection(filename))
    }).pipe(Effect.provide(threadDatabaseReader(filename)))
  }).pipe(
    Effect.provideService(ReaderPriority, threads === null ? 'Maintenance' : 'Tasks'),
    Effect.mapError(readError),
  )

export const onTaskCommit = (filename: string, notify: () => void) =>
  Effect.flatMap(serverDatabase(filename), (database) =>
    database ? Effect.asVoid(database.subscribeTasks(notify)) : Effect.void,
  )

export const readOpenTaskRuns = (filename: string) => readTaskEvents(filename, null)

export const readTaskProgress = (filename: string, threads: ReadonlyArray<ThreadId>) =>
  threads.length === 0 ? Effect.succeed([]) : readTaskEvents(filename, threads)

export const readInputReceiptEvents = (filename: string, threadId: ThreadId, inputId: InputId) =>
  Effect.gen(function* () {
    const key = yield* Schema.encodeEffect(Schema.fromJsonString(InputId))(inputId)
    const lookup = { threadId, inputId, key }
    const { sql, receipt } = yield* openEventDatabase(filename, lookup)

    if (receipt) {
      return receipt
    }

    const rows = yield* sql<SavedRow>`
      WITH receipt AS (
        SELECT sequence, json_extract(payload, '$._tag') AS tag
        ${receiptSource(sql, lookup)}
        ORDER BY sequence LIMIT 1
      )
      SELECT sequence, payload, output_zstd, recorded_at AS recordedAt FROM thread_events
      WHERE thread_id = ${threadId} AND sequence IN (
        SELECT sequence FROM receipt
        UNION ALL
        SELECT sequence + 1 FROM receipt WHERE tag = 'QuestionAnswered'
          AND sequence + 1 = (
            SELECT sequence FROM thread_events
            WHERE thread_id = ${threadId}
              AND ${besideNotices(sql)}
            ORDER BY sequence DESC LIMIT 1
          )
        UNION ALL
        SELECT (
          SELECT sequence FROM thread_events
          WHERE thread_id = ${threadId} AND sequence > receipt.sequence
            AND json_extract(payload, '$._tag') IN ('InputAccepted', 'InputWithdrawn')
            AND json_extract(payload, '$.inputId') = json_extract(${key}, '$')
          ORDER BY sequence LIMIT 1
        ) FROM receipt WHERE tag = 'InputQueued'
      ) ORDER BY sequence
    `.pipe(batchThreadLookup)

    return (yield* readHistoryRows(rows, 0)).events
  }).pipe(Effect.scoped, Effect.mapError(readError))

export const archiveHistory = (sql: SqlClient.SqlClient) => {
  const write = eventWriter(sql)

  const pending = SqlSchema.findAll({
    Request: Schema.Array(ThreadId),
    Result: Schema.Struct({ threadId: ThreadId, inputId: InputId }),
    execute: (ids) => sql`
      SELECT thread_id AS threadId, json_extract(payload, '$.inputId') AS inputId
      FROM thread_events queued INDEXED BY thread_events_input_receipt
      WHERE thread_id IN ${sql.in(ids)} AND ${receiptEvent(sql)}
        AND json_extract(payload, '$._tag') = 'InputQueued'
        AND json_extract(payload, '$.delivery') = 'FollowUp'
        AND json_type(payload, '$.background') = 'array'
        AND NOT EXISTS (
          SELECT 1 FROM thread_events settled
          WHERE settled.thread_id = queued.thread_id AND settled.sequence > queued.sequence
            AND json_extract(settled.payload, '$._tag') IN ('InputAccepted', 'InputWithdrawn')
            AND json_extract(settled.payload, '$.inputId') = json_extract(queued.payload, '$.inputId')
        )
      ORDER BY sequence
    `,
  })

  const withdrawBackgroundInputs = Effect.fnUntraced(function* (ids: ReadonlyArray<ThreadId>) {
    const receipts = yield* sql`
      SELECT 1 FROM sqlite_schema WHERE type = 'index' AND name = 'thread_events_input_receipt'
    `

    if (receipts.length === 0 || ids.length === 0) {
      return
    }

    for (const { threadId, inputId } of yield* pending(ids)) {
      yield* write(threadId, { _tag: 'InputWithdrawn', inputId })
    }
  })

  return {
    withdrawBackgroundInputs,
    endPausedWorker: (worker: ThreadId, runId: RunId, failure: RunFailure) =>
      write(worker, { _tag: 'RunEnded', runId, failure }),
  }
}

type EventDatabase = NonNullable<Effect.Success<ReturnType<typeof serverDatabase>>>

const makeStore = (
  sql: SqlClient.SqlClient,
  database: EventDatabase | undefined,
  search: Effect.Success<typeof makeLogSearch>,
  filename: string,
) => {
  const write = eventWriter(sql)
  const saved = readSavedHistory(sql)
  const waits = savedWaits(sql)
  const writerWaits = savedWaits(database?.writer.sql ?? sql)

  const read = (threadId: ThreadId) =>
    (database ? database.history.read(threadId) : saved(threadId)).pipe(Effect.mapError(readError))

  const roomWatchChanged = Effect.fnUntraced(function* (thread: ThreadId, id: number) {
    const key = [thread, id]

    if ((yield* sql.unsafe(roomWatchClaimSql, key)).length > 0) {
      return false
    }

    if ((yield* sql.unsafe(roomWatchRefundSql, key)).length > 0) {
      yield* sql.unsafe(roomWakeRefundSql, key)
    }

    return true
  })

  const superseded = (
    guard: AppendGuard,
    thread: ThreadId,
    events: ReadonlyArray<ThreadEventData>,
  ) => {
    if ('coordination' in guard) {
      const { query, params } = coordinationCheck(guard, { threadId: thread, events })

      return sql.unsafe(query, params).pipe(Effect.map((rows) => rows.length === 0))
    }

    if ('room' in guard) {
      if ('inputId' in guard.room) {
        return Effect.map(roomDeliveryMember(sql, guard.room), (pending) => !pending)
      }

      return sql
        .unsafe(roomGuardSql, roomGuardBindings(guard.room))
        .pipe(Effect.map((rows) => rows.length === 0))
    }

    if ('roomWatch' in guard) {
      return roomWatchChanged(guard.threadId, guard.roomWatch)
    }

    if ('waits' in guard) {
      return sql
        .unsafe(changedWaitsSql, [JSON.stringify(guard.waits), guard.threadId])
        .pipe(Effect.map((rows) => rows.length > 0))
    }

    const { threadId, after, tags } = guard

    return sql`
      SELECT 1 FROM thread_events
      WHERE thread_id = ${threadId} AND sequence > ${after}
        AND json_extract(payload, '$._tag') IN ${sql.in(tags)}
      LIMIT 1
    `.pipe(Effect.map((rows) => rows.length > 0))
  }

  const commit = (
    threadId: ThreadId,
    events: ReadonlyArray<ThreadEventData>,
    lastOutput?: RetainedOutput,
    unless?: AppendGuard,
  ) => {
    if (events.length === 0) {
      return Effect.succeed([])
    }

    const append = database
      ? database.writer.append({ threadId, events, lastOutput, unless }).pipe(
          Effect.map((saved) =>
            (saved.length === 0 ? [] : events).map((event, index) => {
              const receipt = saved[index]

              if (receipt === undefined) {
                throw new Error('Missing committed event')
              }

              return { ...event, ...receipt }
            }),
          ),
        )
      : sql.withTransaction(
          Effect.gen(function* () {
            if (unless && (yield* superseded(unless, threadId, events))) {
              return []
            }

            const saved = yield* Effect.forEach(events, (event) => write(threadId, event))

            if (lastOutput) {
              yield* saveOutput(sql, threadId, Arr.getUnsafe(saved, saved.length - 1), lastOutput)
            }

            return saved
          }),
        )

    return append.pipe(
      Effect.mapError(appendError),
      Effect.withSpan(
        historyWriteSpan,
        { attributes: { threadId, eventCount: events.length } },
        { captureStackTrace: false },
      ),
    )
  }

  return ThreadStore.of({
    evidence: (id, events, from, through) =>
      loadEvidence(sql, id, events, from, through, filename).pipe(
        Effect.mapError(toolFailureOr('Could not read retained output.')),
      ),
    searchLog: makeLogLookup(sql, database?.writer.sql ?? sql, filename, search),
    readLog: makeLogReader(sql, filename),
    ...storedCells(database?.writer.sql ?? sql, appendError, database),
    append: (threadId, event, output) =>
      commit(threadId, [event], output).pipe(Effect.map((saved) => Arr.getUnsafe(saved, 0))),
    appendBatch: commit,
    acknowledgeWait: (threadId, id) =>
      writerWaits.acknowledge(threadId, id).pipe(Effect.mapError(appendError)),
    backgroundWaits: (threadId) =>
      (database
        ? database.readBackgroundWaits(threadId, () => waits.read(threadId))
        : waits.read(threadId)
      ).pipe(Effect.mapError(readError)),
    awaitedRequests: (threadId) => awaitedRequests(sql, threadId),
    wakesOnOutcome: (threadId) => wakesOnOutcome(sql, threadId),
    unreadRoomPosts: (threadId) => unreadRoomPosts(sql, threadId).pipe(Effect.mapError(readError)),
    stoppedSince: (threadId, since) =>
      sql`
        SELECT 1 FROM thread_events INDEXED BY thread_events_lifecycle
        WHERE thread_id = ${threadId} AND ${lifecycleEvent(sql)} AND recorded_at >= ${since}
          AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag') = 'RunCancelled'
            AND json_type(payload, '$.source') IS NULL END
        LIMIT 1
      `.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.mapError(readError),
      ),
    read,
    readForSequence: (threadId, sequence) =>
      (database
        ? database.history.readForSequence(threadId, sequence)
        : readEventSources(sql, threadId, sequence)
      ).pipe(
        Effect.mapError(readError),
        Effect.flatMap((events) => (events ? Effect.succeed(events) : read(threadId))),
      ),
    readForFollow: (threadId, after) =>
      (database ? database.history.readForFollow(threadId, after) : saved(threadId)).pipe(
        Effect.mapError(readError),
      ),
    readForRun: (threadId, inputId) =>
      (database ? database.history.readForRun(threadId, inputId) : saved(threadId)).pipe(
        Effect.mapError(readError),
      ),
  })
}

const storeForDatabase = Function.memoize((database: EventDatabase) =>
  makeStore(database.reader, database, database.search, database.filename),
)

const sqliteStore = (filename: string) =>
  Layer.effect(
    ThreadStore,
    Effect.gen(function* () {
      const { sql, database } = yield* openEventDatabase(filename)

      return database
        ? storeForDatabase(database)
        : makeStore(sql, database, yield* makeLogSearch, filename)
    }).pipe(Effect.mapError((cause) => new ThreadStoreError({ operation: 'open', cause }))),
  )
