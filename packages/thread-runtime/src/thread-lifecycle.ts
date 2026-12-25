import { BunFileSystem } from '@effect/platform-bun'
import { threadDatabaseWriter } from '@harness/agent-loop/thread-database'
import { projectThreadStatus } from '@harness/agent-loop/thread-status'
import { lifecycleEvent, readSavedHistory } from '@harness/agent-loop/thread-store'
import type { ThreadId } from '@harness/contracts/ids'
import { LifecycleRequest, ThreadLifecycle } from '@harness/contracts/thread-lifecycle'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Clock, Effect, Predicate, Schema } from 'effect'
import { SqlClient, SqlError } from 'effect/sql'

import { authorizeOrganization } from './coordination.ts'
import { checkCompletion, checkSnooze } from './thread-completion.ts'
import { ensureLifecycleSchema, wakeDue } from './thread-lifecycle-wake.ts'
import { threadRunIsLive } from './thread-runtime.ts'

export { checkCompletion } from './thread-completion.ts'

type Options = {
  readonly source?: ThreadId
  readonly reason?: 'Inactivity' | 'Merged'
  readonly guard?: (
    sql: SqlClient.SqlClient,
  ) => Effect.Effect<void, WorkspaceError | SqlError.SqlError>
}

const invalid = () => new WorkspaceError({ reason: 'InvalidSettings' })
const stale = () => new WorkspaceError({ reason: 'Busy' })

export const workspaceFailure = (error: unknown) => {
  if (error instanceof WorkspaceError) {
    return error
  }

  if (SqlError.isSqlError(error) && Predicate.hasProperty(error.reason.cause, 'code')) {
    const { code } = error.reason.cause

    if (code === 'SQLITE_READONLY') {
      return new WorkspaceError({ reason: 'ReadOnly' })
    }

    if (code === 'SQLITE_BUSY' || code === 'SQLITE_BUSY_SNAPSHOT') {
      return stale()
    }
  }

  return new WorkspaceError({ reason: 'Unavailable' })
}

const validRequest = Schema.is(LifecycleRequest)

const decodeLifecycle = Schema.decodeUnknownEffect(
  Schema.NullOr(Schema.fromJsonString(ThreadLifecycle)),
)

const agentAction = (change: LifecycleRequest['change']) =>
  change._tag === 'Complete' || (change._tag === 'Reopen' && change.snooze === undefined)

const authorize = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  request: LifecycleRequest,
  { source, reason, guard }: Options,
) {
  if (source !== undefined) {
    if (reason || guard || !agentAction(request.change)) {
      return yield* new WorkspaceError({ reason: 'Unauthorized' })
    }

    return yield* authorizeOrganization(sql, source, request.id)
  }

  if ((reason && request.change._tag !== 'Complete') || (guard && !reason)) {
    return yield* invalid()
  }
})

const progressLimit = 128

const checkSequence = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  { id, sequence, change }: LifecycleRequest,
  latest: number,
) {
  if (sequence === latest) {
    return
  }

  if (change._tag !== 'Snooze' && change._tag !== 'Wake' && change._tag !== 'Automatic') {
    return yield* stale()
  }

  if (!sequence || sequence > latest || latest - sequence > progressLimit) {
    return yield* stale()
  }

  const [progress] = yield* sql`
    WITH observed AS (
      SELECT json_extract(payload, '$.runId') AS run, json_extract(payload, '$._tag') AS tag
      FROM thread_events INDEXED BY thread_events_lifecycle
      WHERE thread_id = ${id} AND sequence <= ${sequence} AND ${lifecycleEvent(sql)}
      ORDER BY sequence DESC LIMIT 1
    )
    SELECT 1 FROM observed WHERE tag NOT IN ('RunEnded', 'RunCancelled', 'RunPaused', 'QuestionAsked')
      AND EXISTS (SELECT 1 FROM thread_events WHERE thread_id = ${id} AND sequence = ${sequence})
      AND (
        SELECT COUNT(*) FROM thread_events WHERE thread_id = ${id} AND sequence > ${sequence}
          AND json_extract(payload, '$.runId') = observed.run
          AND CASE json_extract(payload, '$._tag')
            WHEN 'ItemCompleted' THEN json_extract(payload, '$.item._tag') IN ('AssistantText', 'Reasoning', 'ToolCall')
            WHEN 'ResponseEnded' THEN 1
            WHEN 'ToolCallStarted' THEN 1
            WHEN 'ToolCallFinished' THEN json_extract(payload, '$.outcome._tag') = 'Completed'
          END
      ) = ${latest - sequence}
  `

  if (!progress) {
    return yield* stale()
  }
})

const current = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, request: LifecycleRequest) {
  const [row] = yield* sql<{
    readonly coordinator: string | null
    readonly archived_at: number | null
    readonly read_only: number
    readonly pinned_at: number | null
    readonly read_sequence: number
    readonly starting: number
    readonly lifecycle: string | null
    readonly sequence: number
  }>`
    SELECT coordinator, archived_at, read_only, pinned_at, read_sequence, lifecycle,
      EXISTS (SELECT 1 FROM thread_starts WHERE id = t.id) AS starting,
      (SELECT COALESCE(MAX(sequence), 0) FROM thread_events WHERE thread_id = t.id) AS sequence
    FROM threads t WHERE id = ${request.id}
      AND NOT EXISTS (SELECT 1 FROM projects WHERE path = COALESCE(t.project, t.cwd) AND removed_at IS NOT NULL)
  `

  if (!row) {
    return yield* new WorkspaceError({ reason: 'NotFound' })
  }

  if (row.coordinator !== null) {
    return yield* new WorkspaceError({ reason: 'WorkerThread' })
  }

  if (row.archived_at !== null) {
    return yield* new WorkspaceError({ reason: 'Archived' })
  }

  if (row.read_only) {
    return yield* new WorkspaceError({ reason: 'ReadOnly' })
  }

  if (row.starting) {
    return yield* new WorkspaceError({ reason: 'OpenRun' })
  }

  const lifecycle =
    (yield* decodeLifecycle(row.lifecycle)) ??
    ({ state: 'Active', revision: null, never: false } as const)

  if (lifecycle.revision !== request.revision) {
    return yield* stale()
  }

  yield* checkSequence(sql, request, row.sequence)

  return {
    lifecycle,
    sequence: row.sequence,
    readSequence: row.read_sequence,
    pinned: row.pinned_at !== null,
  }
})

type Snapshot = Effect.Success<ReturnType<typeof current>>

const complete = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  id: ThreadId,
  { lifecycle, readSequence, pinned }: Snapshot,
  options: Options,
) {
  const protectResults = options.source !== undefined || options.reason !== undefined

  if (lifecycle.state === 'Completed') {
    return yield* invalid()
  }

  if (protectResults && (pinned || lifecycle.state === 'Snoozed')) {
    return yield* stale()
  }

  if (options.reason && lifecycle.never) {
    return yield* stale()
  }

  yield* checkCompletion(sql, id, readSequence, protectResults)
})

type Snooze = Extract<LifecycleRequest['change'], { _tag: 'Reopen' }>['snooze']

const expired = (until: number | null, at: number) => until !== null && until <= at

const transition = (
  { lifecycle }: Snapshot,
  change: LifecycleRequest['change'],
  at: number,
  reason: ThreadLifecycle['reason'] = 'Manual',
): ThreadLifecycle | undefined => {
  const next = { revision: crypto.randomUUID(), at, never: lifecycle.never === true }

  const restore = (snooze: Snooze): ThreadLifecycle => {
    if (!snooze || expired(snooze.until, at)) {
      return { ...next, state: 'Active' }
    }

    return {
      ...next,
      state: 'Snoozed',
      wakeOnResult: snooze.wakeOnResult,
      ...(snooze.until !== null && { until: snooze.until }),
    }
  }

  switch (change._tag) {
    case 'Complete':
      return { ...next, state: 'Completed', reason }
    case 'Snooze':
      return restore(change)
    case 'Wake':
      return lifecycle.state === 'Snoozed' ? { ...next, state: 'Active' } : undefined
    case 'Reopen':
      return lifecycle.state === 'Completed' ? restore(change.snooze) : undefined
    case 'Automatic':
      return { ...lifecycle, ...next, never: change.never }
  }
}

const alreadyInterrupted = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  database: string,
  id: ThreadId,
) {
  const live = yield* threadRunIsLive(database, id).pipe(
    Effect.provide(BunFileSystem.layer),
    Effect.orElseSucceed(() => true),
  )

  if (live) {
    return false
  }

  const { alert } = projectThreadStatus(yield* readSavedHistory(sql)(id), 0, false)

  return alert?.kind === 'Failed' && alert.reason === 'RunInterrupted'
})

const recordInterruption = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  database: string,
  { id, change }: LifecycleRequest,
  { sequence }: Snapshot,
  next: ThreadLifecycle,
) {
  return change._tag === 'Snooze' && (yield* alreadyInterrupted(sql, database, id))
    ? { ...next, interruptedSequence: sequence }
    : next
})

const changeLifecycle = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  database: string,
  request: LifecycleRequest,
  options: Options,
) {
  if (!validRequest(request)) {
    return yield* invalid()
  }

  yield* authorize(sql, request, options)

  if (options.guard) {
    yield* options.guard(sql)
  }

  const snapshot = yield* current(sql, request)

  const { change, id } = request
  const at = yield* Clock.currentTimeMillis

  if (change._tag === 'Complete') {
    yield* complete(sql, id, snapshot, options)
  }

  if (change._tag === 'Snooze') {
    if (snapshot.lifecycle.state === 'Completed' || expired(change.until, at)) {
      return yield* invalid()
    }

    yield* checkSnooze(sql, id)
  }

  const changed = transition(snapshot, change, at, options.reason)

  if (!changed) {
    return yield* invalid()
  }

  const next = yield* recordInterruption(sql, database, request, snapshot, changed)

  const updated = yield* sql`
    UPDATE threads SET lifecycle = ${JSON.stringify(next)}
    WHERE id = ${request.id}
      AND json_extract(lifecycle, '$.revision') IS ${request.revision}
      AND (SELECT COALESCE(MAX(sequence), 0) FROM thread_events WHERE thread_id = ${request.id}) = ${snapshot.sequence}
    RETURNING id
  `

  if (!updated.length) {
    return yield* stale()
  }

  return next
})

export const makeThreadLifecycle = (database: string) => {
  const writer = threadDatabaseWriter(database)

  const write = <A, E>(
    changing: boolean,
    operation: (sql: SqlClient.SqlClient) => Effect.Effect<A, E>,
  ) =>
    Effect.flatMap(SqlClient.SqlClient, (sql) =>
      Effect.andThen(
        ensureLifecycleSchema(sql, database, changing),
        sql.withTransaction(operation(sql)),
      ),
    ).pipe(Effect.provide(writer))

  return {
    change: (
      request: LifecycleRequest,
      options: Options = {},
    ): Effect.Effect<ThreadLifecycle, WorkspaceError> =>
      write(true, (sql) => changeLifecycle(sql, database, request, options)).pipe(
        Effect.mapError(workspaceFailure),
      ),
    wakeDue: () => write(false, wakeDue),
  }
}
