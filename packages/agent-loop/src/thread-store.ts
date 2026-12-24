import { InputId, ThreadId } from '@harness/contracts/ids'
import type { RunId } from '@harness/contracts/ids'
import { RecordedAt } from '@harness/contracts/thread-event'
import type { RunFailure, ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import {
  Array as Arr,
  Clock,
  Context,
  Effect,
  Function,
  Layer,
  Predicate,
  Schema,
  Scope,
} from 'effect'
import { SqlClient, SqlSchema } from 'effect/sql'

import { storedCells } from './cell-persistence.ts'
import type { CellPersistence } from './cell-persistence.ts'
import { openEventDatabase } from './event-schema.ts'
import { eventWriter } from './event-writer.ts'
import { projectedTasks, taskProgress } from './open-task-runs.ts'
import { loadEvidence } from './retained-output.ts'
import type { RetainedOutput } from './retained-output.ts'
import { makeLogLookup } from './saved-search.ts'
import { readHistoryRows, readSavedHistory } from './saved-thread-history.ts'
import type { SavedRow } from './saved-thread-history.ts'
import { makeLogReader, readEventSources } from './saved-thread-log.ts'
import { confirmed, RunOwners } from './staged-commands.ts'
import type { Confirmation } from './staged-commands.ts'
import { makeStagedThread } from './staged-thread.ts'
import {
  batchThreadLookup,
  ReaderPriority,
  serverDatabase,
  threadDatabaseReader,
} from './thread-database.ts'
import { appendError, threadEventAppend } from './thread-event-append.ts'
import { assistantText, lifecycleEvent, receiptEvent } from './thread-event-filters.ts'
import { makeLogSearch } from './thread-log.ts'
import { isReaderAdmissionFailure, ThreadStoreError } from './thread-store-error.ts'
import { ToolFailure } from './tool-registry.ts'

export { workspaceStateTriggers } from './thread-workspace-state.ts'

export { latestThreadAccount } from './event-schema.ts'

export { isReaderAdmissionFailure, ThreadStoreError }

export { lifecycleEvent, readSavedHistory }

export { collectLog } from './thread-log.ts'

export { clipExcerpt, outcomeStatus } from './event-text.ts'

export { readSavedLog, referencesInRun } from './saved-thread-log.ts'

export type { LogAccess } from './log-access.ts'

export { inaccessible } from './log-access.ts'

const readError = (cause: unknown) => new ThreadStoreError({ operation: 'read', cause })

export class ThreadStore extends Context.Service<
  ThreadStore,
  CellPersistence & {
    readonly own: (
      threadId: ThreadId,
      notify?: (event: ThreadEvent) => void,
    ) => Effect.Effect<boolean, ThreadStoreError, Scope.Scope>
    readonly isRunActive: (
      threadId: ThreadId,
      runId: RunId,
    ) => Effect.Effect<boolean, ThreadStoreError>
    readonly afterCommit: SqlClient.SqlClient['afterCommit']
    readonly owned: (threadId: ThreadId) => Effect.Effect<boolean>
    readonly flushForLaunch: (threadId: ThreadId) => Effect.Effect<void>
    readonly settle: (threadId: ThreadId) => Effect.Effect<boolean, ThreadStoreError>
    readonly recover: (threadId: ThreadId, stop?: Effect.Effect<void>) => Effect.Effect<void>
    readonly stage: (
      threadId: ThreadId,
      events: ReadonlyArray<ThreadEventData>,
      lastOutput?: RetainedOutput,
    ) => Effect.Effect<ReadonlyArray<ThreadEvent>, ThreadStoreError>
    readonly stageCall: (
      threadId: ThreadId,
      event: Extract<ThreadEventData, { _tag: 'ToolCallStarted' }>,
    ) => Effect.Effect<Confirmation, ThreadStoreError>
    readonly stageCellStart: CellPersistence['startCell']
    readonly stageCellEnd: CellPersistence['commitCell']
    readonly tryEnd: (
      threadId: ThreadId,
      events: ReadonlyArray<ThreadEventData>,
    ) => Effect.Effect<boolean, ThreadStoreError>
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
      ifActive?: RunId,
    ) => Effect.Effect<ReadonlyArray<ThreadEvent>, ThreadStoreError>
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
      refresh?: 'Revalidate',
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
    const { sql } = yield* openEventDatabase(filename)

    const key = yield* Schema.encodeEffect(Schema.fromJsonString(InputId))(inputId)

    const rows = yield* sql<SavedRow>`
      WITH receipt AS (
        SELECT sequence, json_extract(payload, '$._tag') AS tag
        FROM thread_events INDEXED BY thread_events_input_receipt
        WHERE thread_id = ${threadId} AND ${receiptEvent(sql)}
          AND json_extract(payload, '$.inputId') = json_extract(${key}, '$')
        ORDER BY sequence LIMIT 1
      )
      SELECT sequence, payload, output_zstd, recorded_at AS recordedAt FROM thread_events
      WHERE thread_id = ${threadId} AND sequence IN (
        SELECT sequence FROM receipt
        UNION ALL
        SELECT sequence + 1 FROM receipt WHERE tag = 'QuestionAnswered'
          AND sequence + 1 = (SELECT MAX(sequence) FROM thread_events WHERE thread_id = ${threadId})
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
        AND json_type(payload, '$.background') IN ('true', 'array')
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
  const writer = database?.writer.sql ?? sql
  const { commit, isRunActive } = threadEventAppend(sql, database?.writer)
  const saved = readSavedHistory(sql)

  const read = (threadId: ThreadId) =>
    (database ? database.history.read(threadId) : saved(threadId)).pipe(Effect.mapError(readError))

  const owners = new Map<ThreadId, ReturnType<typeof makeStagedThread>>()

  const own = Effect.fnUntraced(function* (
    id: ThreadId,
    notify: (event: ThreadEvent) => void = () => undefined,
  ) {
    if (!database) {
      return false
    }

    const scope = yield* Scope.fork(yield* Effect.scope)
    const owner = makeStagedThread(database, id, scope, yield* Clock.Clock, notify)

    yield* Effect.acquireRelease(
      Effect.suspend(() => {
        if (owners.has(id)) {
          return Effect.fail(appendError('Thread already owned.'))
        }

        owners.set(id, owner)

        return Effect.void
      }),
      () => owner.close.pipe(Effect.ensuring(Effect.sync(() => owners.delete(id)))),
    )

    yield* Effect.updateServiceScoped(RunOwners, (current) => new Set(current).add(owner.token))

    return true
  })

  const settle = (id: ThreadId) =>
    Effect.suspend(() => owners.get(id)?.settle ?? Effect.succeed(false))

  const committed = <A, E>(id: ThreadId, read: Effect.Effect<A, E>) =>
    Effect.suspend(() => {
      const owner = owners.get(id)

      return owner ? Effect.andThen(Effect.ignore(owner.settle), read) : read
    })

  const lookup = makeLogLookup(sql, writer, filename, search)
  const log = makeLogReader(sql, filename)
  const cells = storedCells(writer, appendError, database)

  const start =
    (durable: boolean): CellPersistence['startCell'] =>
    (id, event) =>
      Effect.suspend(() => {
        const direct = () => cells.startCell(id, event)

        return owners.get(id)?.start(event, direct, durable) ?? direct()
      })

  const complete =
    (durable: boolean): CellPersistence['commitCell'] =>
    (id, event, writes, stop) =>
      Effect.suspend(() => {
        const direct = () => cells.commitCell(id, event, writes, stop)

        return owners.get(id)?.complete(event, writes, stop, direct, durable) ?? direct()
      })

  const batch =
    (durable: boolean): ThreadStore['Service']['appendBatch'] =>
    (id, events, output, ifActive) =>
      Effect.suspend(() => {
        const direct = () => commit(id, events, output, ifActive)

        return owners.get(id)?.write(events, output, direct, durable, ifActive) ?? direct()
      })

  const appendBatch = batch(true)

  return ThreadStore.of({
    own,
    isRunActive,
    afterCommit: writer.afterCommit,
    owned: (id) => Effect.sync(() => owners.has(id)),
    flushForLaunch: (id) => Effect.suspend(() => owners.get(id)?.flushForLaunch ?? Effect.void),
    settle,
    recover: (id, stop = Effect.void) =>
      Effect.suspend(() => owners.get(id)?.recover(stop) ?? stop),
    stage: batch(false),
    stageCall: (id, event) =>
      Effect.suspend(() => {
        const direct = () => commit(id, [event])

        return owners.get(id)?.call(event, direct) ?? Effect.as(direct(), confirmed)
      }),
    tryEnd: (id, events) =>
      Effect.suspend(() => owners.get(id)?.finish(events) ?? Effect.as(commit(id, events), true)),
    startCell: start(true),
    commitCell: complete(true),
    stageCellStart: start(false),
    stageCellEnd: complete(false),
    evidence: (id, events, from, through) =>
      committed(id, loadEvidence(sql, id, events, from, through, filename)).pipe(
        Effect.mapError((error) =>
          error._tag === 'ToolFailure'
            ? error
            : new ToolFailure({ message: 'Could not read retained output.' }),
        ),
      ),
    searchLog: (id, ...args) => committed(id, lookup(id, ...args)),
    readLog: (id, ...args) => committed(id, log(id, ...args)),
    append: (threadId, event, output) =>
      appendBatch(threadId, [event], output).pipe(Effect.map((saved) => Arr.getUnsafe(saved, 0))),
    appendBatch,
    read: (id) => committed(id, read(id)),
    readForSequence: (threadId, sequence) =>
      committed(
        threadId,
        database
          ? database.history.readForSequence(threadId, sequence)
          : readEventSources(sql, threadId, sequence),
      ).pipe(
        Effect.mapError(readError),
        Effect.flatMap((events) => (events ? Effect.succeed(events) : read(threadId))),
      ),
    readForFollow: (threadId, after) =>
      committed(
        threadId,
        database ? database.history.readForFollow(threadId, after) : saved(threadId),
      ).pipe(Effect.mapError(readError)),
    readForRun: (threadId, inputId, refresh) =>
      Effect.flatMap(RunOwners, (current) => {
        const owner = owners.get(threadId)

        return owner && current.has(owner.token)
          ? owner.readForRun(inputId, refresh)
          : committed(
              threadId,
              database ? database.history.readForRun(threadId, inputId) : saved(threadId),
            ).pipe(Effect.mapError(readError))
      }),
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
