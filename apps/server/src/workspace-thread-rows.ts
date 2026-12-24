import { workspaceListRow } from '@harness/agent-loop/thread-database'
import type {
  WorkspaceSnapshotData,
  WorkspaceStartRow,
  WorkspaceThreadRow,
} from '@harness/agent-loop/thread-database'
import {
  lifecycleEvent,
  readSavedHistory,
  workspaceWaitSequences,
} from '@harness/agent-loop/thread-store'
import { ThreadId } from '@harness/contracts/ids'
import { RecordedAt, StoredThreadEventData, ThreadSequence } from '@harness/contracts/thread-event'
import type { ThreadAlertPreviewKey } from '@harness/contracts/workspace-rpc'
import { firstAcceptedInput } from '@harness/thread-runtime/thread-organization'
import { Effect, Option, Schema } from 'effect'
import type { SqlClient, Statement } from 'effect/sql'
import { SqlSchema } from 'effect/sql'

import { storedResume } from './quota-resume-store.ts'
import { savedColumns, savedTables } from './saved-columns.ts'
import { threadAlertPreviews } from './thread-alert-previews.ts'
import { threadAlertText } from './thread-alert-text.ts'
import { makeThreadRowReads } from './thread-row-reads.ts'
import { noMeterSources } from './workspace-meters.ts'
import type { MeterSources } from './workspace-meters.ts'
import { ThreadRow, ThreadStart } from './workspace-thread-summary.ts'
import { unavailable } from './workspace-unavailable.ts'
import { makeThreadViewReads } from './workspace-view-reads.ts'

export const EventRow = Schema.Struct({
  sequence: ThreadSequence,
  recordedAt: RecordedAt,
  data: Schema.fromJsonString(StoredThreadEventData),
})

const SavedThread = Schema.Struct({
  ...ThreadRow.fields,
  resume: Schema.NullOr(storedResume),
  speed: Schema.NonEmptyString,
  account: Schema.NullOr(Schema.String),
  systemPrompt: Schema.NullOr(Schema.String),
  readOnly: Schema.NullOr(Schema.BooleanFromBit),
})

const ActivityRow = Schema.Struct({
  ...ThreadRow.fields,
  lastActivityAt: RecordedAt,
  lifecycle: Schema.String,
})

const ActiveEventRow = Schema.Struct({
  id: ThreadId,
  derivedTitle: Schema.NullOr(Schema.String),
  lastActivityAt: RecordedAt,
  lifecycle: Schema.String,
})

const SavedRevision = Schema.Struct({
  resume: Schema.optionalKey(Schema.NullOr(Schema.String)),
  sequence: Schema.Natural,
  readSequence: Schema.Natural,
  model: Schema.NullOr(Schema.String),
  thinking: Schema.NullOr(Schema.String),
  speed: Schema.NullOr(Schema.String),
  account: Schema.NullOr(Schema.String),
  archivedAt: Schema.NullOr(Schema.Natural),
  savedTitle: Schema.NullOr(Schema.String),
  pinnedAt: Schema.NullOr(Schema.Natural),
  threadGroup: Schema.optionalKey(Schema.NullOr(Schema.String)),
  projectName: Schema.NullOr(Schema.String),
})

export type SavedRevision = typeof SavedRevision.Type

const threadQueries = (
  sql: SqlClient.SqlClient,
  tables: Effect.Success<ReturnType<typeof savedTables>>,
) => {
  const columns = savedColumns(sql, tables)

  const { project, projectName, readSequence, coordinator, account, archivedAt, recordedAt } =
    columns

  const lastSequence = tables.events
    ? sql`(SELECT COALESCE(MAX(sequence), 0) FROM thread_events WHERE thread_id = t.id)`
    : sql`0`

  const derivedTitle = tables.events
    ? sql`(SELECT text FROM (${firstAcceptedInput(sql, sql`t.id`)}))`
    : sql`NULL`

  const title = sql`COALESCE(${columns.savedTitle}, ${derivedTitle})`

  const threadFields = sql`
    t.id, t.cwd, ${project} AS project, ${projectName} AS projectName, t.model, t.thinking, ${title} AS title,
    ${readSequence} AS readSequence, ${coordinator} AS coordinator, ${archivedAt} AS archivedAt,
    ${columns.pinnedAt} AS pinnedAt, ${columns.threadGroup} AS threadGroup
  `

  const tag = sql`CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag') END`
  const lifecycle = lifecycleEvent(sql)

  const lifecycleTable = tables.lifecycleIndex
    ? sql`thread_events INDEXED BY thread_events_lifecycle`
    : sql`thread_events`

  const runLifecycle = (id: Statement.Fragment) => {
    const latest = sql`
      SELECT sequence FROM ${lifecycleTable} WHERE thread_id = ${id} AND ${lifecycle}
      ORDER BY sequence DESC LIMIT 1
    `

    const previousEnd = sql`
      SELECT sequence FROM ${lifecycleTable} WHERE thread_id = ${id} AND sequence < (${latest})
        AND ${lifecycle} AND ${tag} IN ('RunEnded', 'RunCancelled')
      ORDER BY sequence DESC LIMIT 1
    `

    const after = sql`COALESCE((${previousEnd}), 0)`

    return tables.events
      ? sql`(SELECT json_group_array(json_object('sequence', sequence, 'recordedAt', eventTime, 'data', payload))
          FROM (
            SELECT sequence, ${recordedAt} AS eventTime, payload FROM ${lifecycleTable}
            WHERE thread_id = ${id} AND sequence > ${after} AND ${lifecycle}
            UNION ALL
            SELECT sequence, ${recordedAt} AS eventTime, payload FROM thread_events
            WHERE thread_id = ${id} AND sequence IN (${workspaceWaitSequences(sql, id, after, tables.waitIndex)})
            ORDER BY sequence
          ))`
      : sql`'[]'`
  }

  const activityFields = tables.events
    ? sql`
    (SELECT CASE WHEN typeof(${recordedAt}) = 'integer' AND ${recordedAt} BETWEEN 0 AND ${Number.MAX_SAFE_INTEGER}
      THEN ${recordedAt} END FROM thread_events WHERE thread_id = t.id ORDER BY sequence DESC LIMIT 1) AS lastActivityAt,
    ${runLifecycle(sql`t.id`)} AS lifecycle
  `
    : sql`NULL AS lastActivityAt, '[]' AS lifecycle`

  const starts = SqlSchema.findAll({
    Request: Schema.UndefinedOr(Schema.Array(ThreadId)),
    Result: ThreadStart,
    execute: (ids) => sql`
      SELECT s.id, s.request, s.started_at AS startedAt, s.failure,
        ${tables.startRevision ? sql`s.revision` : sql`0`} AS revision,
        ${columns.start.projectName} AS projectName
      FROM thread_starts s WHERE ${ids === undefined ? columns.start.listed : sql`s.id IN ${sql.in(ids)}`}
    `,
  })

  const submitted = tables.starts
    ? sql`NOT EXISTS (SELECT 1 FROM thread_starts s WHERE s.id = t.id)`
    : sql`1`

  const list = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ActivityRow,
    execute: () =>
      sql`SELECT ${threadFields}, ${activityFields} FROM threads t WHERE ${columns.listed} AND ${submitted}
        ORDER BY ${project}, t.id`,
  })

  const projectedTitle = tables.events
    ? sql`COALESCE(${columns.savedTitle}, ws.derived_title)`
    : columns.savedTitle

  const projectedStarts = () =>
    sql<WorkspaceStartRow>`
      SELECT s.id, s.request, s.started_at AS startedAt, s.failure,
        ${tables.startRevision ? sql`s.revision` : sql`0`} AS revision,
        ${columns.start.projectName} AS projectName
      FROM thread_starts s WHERE ${columns.start.listed}
    `

  const projectedRows = () =>
    sql<WorkspaceThreadRow>`
      SELECT t.id, t.cwd, ${project} AS project, ${projectName} AS projectName, t.model, t.thinking,
        ${projectedTitle} AS title, ${readSequence} AS readSequence, ${coordinator} AS coordinator,
        ${archivedAt} AS archivedAt, ${columns.pinnedAt} AS pinnedAt,
        ${columns.threadGroup} AS threadGroup,
        ${tables.events ? sql`ws.last_activity_at` : sql`NULL`} AS lastActivityAt,
        ${tables.events ? sql`COALESCE(ws.settled_kind, 'Idle')` : sql`'Idle'`} AS settledKind,
        ${tables.events ? sql`ws.completed_sequence` : sql`NULL`} AS completedSequence,
        ${tables.events ? sql`ws.run_started_at` : sql`NULL`} AS runStartedAt
      FROM threads t
      ${tables.events ? sql`LEFT JOIN thread_workspace_state ws ON ws.thread_id = t.id` : sql``}
      WHERE ${columns.listed} AND ${submitted}
      ORDER BY ${project}, t.id
    `

  const eventActivity = (id: Statement.Fragment) => {
    const derived = tables.events
      ? sql`(SELECT text FROM (${firstAcceptedInput(sql, id)}))`
      : sql`NULL`

    const lastTime = tables.events
      ? sql`(SELECT CASE WHEN typeof(${recordedAt}) = 'integer' AND ${recordedAt} BETWEEN 0 AND ${Number.MAX_SAFE_INTEGER}
          THEN ${recordedAt} END FROM thread_events WHERE thread_id = ${id} ORDER BY sequence DESC LIMIT 1)`
      : sql`NULL`

    return sql`${derived} AS derivedTitle, ${lastTime} AS lastActivityAt, ${runLifecycle(id)} AS lifecycle`
  }

  const listByIds = SqlSchema.findAll({
    Request: Schema.Array(ThreadId),
    Result: ActiveEventRow,
    execute: (ids) =>
      sql`SELECT item.value AS id, ${eventActivity(sql`item.value`)} FROM json_each(${JSON.stringify(ids)}) item`,
  })

  const findEventActivity = SqlSchema.findOne({
    Request: ThreadId,
    Result: ActiveEventRow,
    execute: (id) => sql`SELECT ${id} AS id, ${eventActivity(sql`${id}`)}`,
  })

  const findActivity = SqlSchema.findOne({
    Request: ThreadId,
    Result: ActivityRow,
    execute: (id) =>
      sql`SELECT ${threadFields}, ${activityFields} FROM threads t WHERE t.id = ${id}`,
  })

  const find = SqlSchema.findAll({
    Request: Schema.Array(ThreadId),
    Result: SavedThread,
    execute: (ids) => sql`SELECT ${threadFields}, t.speed, ${account} AS account,
      ${columns.resume} AS resume, ${columns.readOnly} AS readOnly,
      t.system_prompt AS systemPrompt FROM threads t WHERE t.id IN ${sql.in(ids)}`,
  })

  const session = SqlSchema.findAll({
    Request: Schema.Array(ThreadId),
    Result: Schema.Struct({
      id: ThreadId,
      cwd: ThreadRow.fields.cwd,
      model: ThreadRow.fields.model,
      thinking: ThreadRow.fields.thinking,
      speed: SavedThread.fields.speed,
      coordinator: ThreadRow.fields.coordinator,
      sequence: Schema.Natural,
      lifecycle: Schema.String,
    }),
    execute: (ids) => sql`
      SELECT t.id, t.cwd, t.model, t.thinking, t.speed, ${coordinator} AS coordinator,
        ${lastSequence} AS sequence, ${runLifecycle(sql`t.id`)} AS lifecycle
      FROM threads t WHERE t.id IN ${sql.in(ids)}
    `,
  })

  const revision = SqlSchema.findAll({
    Request: Schema.Array(ThreadId),
    Result: Schema.Struct({ ...SavedRevision.fields, id: ThreadId, cwd: ThreadRow.fields.cwd }),
    execute: (ids) =>
      sql`SELECT t.id, ${lastSequence} AS sequence, ${readSequence} AS readSequence, t.cwd, t.model, t.thinking,
        t.speed, ${account} AS account, ${archivedAt} AS archivedAt,
        ${columns.resume} AS resume,
        ${columns.savedTitle} AS savedTitle, ${columns.pinnedAt} AS pinnedAt,
        ${columns.threadGroup} AS threadGroup,
        ${projectName} AS projectName
        FROM threads t WHERE t.id IN ${sql.in(ids)}`,
  })

  return {
    starts,
    previews: (keys: ReadonlyArray<ThreadAlertPreviewKey>) =>
      threadAlertPreviews(
        sql,
        sql`${columns.listed} AND ${submitted} AND ${coordinator} IS NULL AND ${archivedAt} IS NULL`,
        lifecycleTable,
      )(keys),
    list,
    projectedStarts,
    projectedRows,
    listByIds,
    findEventActivity,
    findActivity,
    find,
    session,
    revision,
    events: readSavedHistory(sql, recordedAt),
  }
}

export const workspaceThreadRows = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  sources: MeterSources = noMeterSources,
) {
  const snapshot = <A, E>(
    read: (
      tables: Effect.Success<ReturnType<typeof savedTables>>,
      queries: ReturnType<typeof threadQueries>,
    ) => Effect.Effect<A, E>,
  ) =>
    savedTables(sql).pipe(
      Effect.flatMap((tables) => read(tables, threadQueries(sql, tables))),
      sql.withTransaction,
      Effect.mapError(unavailable),
    )

  const lookup = <A extends { readonly id: ThreadId }>(
    select: (
      queries: ReturnType<typeof threadQueries>,
      ids: ReadonlyArray<ThreadId>,
    ) => Effect.Effect<ReadonlyArray<A>, unknown>,
  ) => {
    const read = (ids: ReadonlyArray<ThreadId>) =>
      snapshot((tables, queries) =>
        Effect.gen(function* () {
          const starts = new Map(
            (tables.starts ? yield* queries.starts(ids) : []).map((start) => [start.id, start]),
          )

          const remaining = starts.size > 0 ? ids.filter((id) => !starts.has(id)) : ids

          const rows = new Map(
            (tables.threads && remaining.length > 0 ? yield* select(queries, remaining) : []).map(
              (row) => [row.id, row],
            ),
          )

          const view = yield* Effect.cached(
            makeThreadViewReads(sql, sources, remaining, tables.quotas),
          )

          return (id: ThreadId) => {
            const start = starts.get(id)

            if (start !== undefined) {
              return { start }
            }

            return {
              row: Option.fromNullishOr(rows.get(id)),
              resumes: tables.resumes,
              view,
              events: tables.events ? queries.events : undefined,
              recordedAt: tables.recordedAt,
            }
          }
        }),
      )

    return makeThreadRowReads(sql, read)
  }

  return {
    previews: (keys: ReadonlyArray<ThreadAlertPreviewKey>) =>
      snapshot((tables, queries) =>
        tables.threads && tables.events && keys.length > 0
          ? queries.previews(keys)
          : Effect.succeed([]),
      ).pipe(
        Effect.map((rows) =>
          rows.map(({ text, ...key }) => ({
            ...key,
            text: threadAlertText(key.kind, text),
          })),
        ),
      ),
    list: snapshot((tables, queries) =>
      Effect.gen(function* () {
        const starts = tables.starts ? yield* queries.starts(undefined) : []
        const rows = tables.threads ? yield* queries.list(undefined) : []

        return { starts, rows, findActivity: queries.findActivity }
      }),
    ),
    listProjected: snapshot((tables, queries) =>
      Effect.gen(function* (): Effect.fn.Return<WorkspaceSnapshotData | null, unknown> {
        if (tables.events && !tables.workspaceState) {
          return null
        }

        const starts = tables.starts ? yield* queries.projectedStarts() : []
        const rows = tables.threads ? yield* queries.projectedRows() : []

        return { starts, rows: rows.map(workspaceListRow) }
      }),
    ),
    listByIds: (ids: ReadonlyArray<ThreadId>) =>
      snapshot((tables, queries) =>
        Effect.gen(function* () {
          const rows = tables.threads && ids.length > 0 ? yield* queries.listByIds(ids) : []

          return { rows, findEventActivity: queries.findEventActivity }
        }),
      ),
    find: yield* lookup((queries, ids) => queries.find(ids)),
    session: yield* lookup((queries, ids) => queries.session(ids)),
    revision: yield* lookup((queries, ids) => queries.revision(ids)),
  }
})
