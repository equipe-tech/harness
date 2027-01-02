import {
  lifecycleEvent,
  readSavedHistory,
  workspaceWaitSequences,
} from '@harness/agent-loop/thread-store'
import { RunId, ThreadId } from '@harness/contracts/ids'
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
import { SavedRevision } from './workspace-thread-revision.ts'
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
  inheritedFrom: Schema.NullOr(ThreadId),
  inheritedThrough: Schema.NullOr(Schema.Natural),
  parentCaptain: ThreadRow.fields.captain,
  runOrders: Schema.NullOr(
    Schema.fromJsonString(Schema.Struct({ runId: RunId, text: Schema.String })),
  ),
})

const activityFields = {
  lastActivityAt: RecordedAt,
  lifecycleSequence: Schema.Natural,
  runEvents: Schema.String,
}

const ActivityRow = Schema.Struct({ ...ThreadRow.fields, ...activityFields })

const ActiveEventRow = Schema.Struct({
  id: ThreadId,
  derivedTitle: Schema.NullOr(Schema.String),
  lifecycle: ThreadRow.fields.lifecycle,
  position: ThreadRow.fields.position,
  waits: ThreadRow.fields.waits,
  heldRoomWait: ThreadRow.fields.heldRoomWait,
  ...activityFields,
})

export type ActiveEventRow = typeof ActiveEventRow.Type

export const latestRunRows = (
  sql: SqlClient.SqlClient,
  id: Statement.Fragment,
  lifecycleTable: Statement.Fragment = sql`thread_events INDEXED BY thread_events_lifecycle`,
  recordedAt: Statement.Fragment = sql`recorded_at`,
  waitIndex = true,
) => {
  const tag = sql`CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag') END`
  const lifecycle = lifecycleEvent(sql)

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

  return sql`
    SELECT sequence, ${recordedAt} AS recordedAt, payload AS data FROM ${lifecycleTable}
    WHERE thread_id = ${id} AND sequence > ${after} AND ${lifecycle}
    UNION ALL
    SELECT sequence, ${recordedAt} AS recordedAt, payload AS data FROM thread_events
    WHERE thread_id = ${id} AND sequence IN (${workspaceWaitSequences(sql, id, after, waitIndex)})
    ORDER BY sequence
  `
}

const threadQueries = (
  sql: SqlClient.SqlClient,
  tables: Effect.Success<ReturnType<typeof savedTables>>,
) => {
  const columns = savedColumns(sql, tables)

  const { project, projectName, recordedAt } = columns

  const lastSequence = tables.events
    ? sql`(SELECT COALESCE(MAX(sequence), 0) FROM thread_events WHERE thread_id = t.id)`
    : sql`0`

  const derivedTitle = tables.events
    ? sql`(SELECT text FROM (${firstAcceptedInput(sql, sql`t.id`)}))`
    : sql`NULL`

  const title = sql`COALESCE(t.title, ${derivedTitle})`

  const threadFields = sql`
    t.id, t.cwd, ${project} AS project, ${projectName} AS projectName, t.model, t.thinking, ${title} AS title,
    t.read_sequence AS readSequence, t.coordinator, ${columns.captain} AS captain,
    ${columns.sideAccess} AS sideAccess,
    ${columns.sideFinishedAt} AS sideFinishedAt, t.archived_at AS archivedAt,
    t.pinned_at AS pinnedAt, ${columns.threadGroup} AS threadGroup, ${columns.lifecycle} AS lifecycle,
    ${columns.position} AS position, ${columns.waits} AS waits
  `

  const lifecycleTable = tables.lifecycleIndex
    ? sql`thread_events INDEXED BY thread_events_lifecycle`
    : sql`thread_events`

  const lastTime = tables.events
    ? sql`(SELECT CASE WHEN typeof(${recordedAt}) = 'integer' AND ${recordedAt} BETWEEN 0 AND ${Number.MAX_SAFE_INTEGER}
      THEN ${recordedAt} END FROM thread_events WHERE thread_id = t.id ORDER BY sequence DESC LIMIT 1)`
    : sql`NULL`

  const runEvents = tables.events
    ? sql`(SELECT json_group_array(json_object('sequence', sequence, 'recordedAt', recordedAt, 'data', data))
        FROM (${latestRunRows(sql, sql`t.id`, lifecycleTable, recordedAt, tables.waitIndex)}))`
    : sql`'[]'`

  const activity = sql`${lastTime} AS lastActivityAt, ${lastSequence} AS lifecycleSequence,
    ${runEvents} AS runEvents, ${columns.heldRoomWait} AS heldRoomWait`

  const starts = SqlSchema.findAll({
    Request: Schema.UndefinedOr(Schema.Array(ThreadId)),
    Result: ThreadStart,
    execute: (ids) => sql`
      SELECT s.id, s.request, s.started_at AS startedAt, s.failure,
        s.revision,
        ${columns.start.projectName} AS projectName, ${columns.start.threadGroup} AS threadGroup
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
      sql`SELECT ${threadFields}, ${activity} FROM threads t WHERE ${columns.listed} AND ${submitted}
        ORDER BY ${project}, t.id`,
  })

  const eventActivity = sql`t.id, ${derivedTitle} AS derivedTitle, ${columns.lifecycle} AS lifecycle,
    ${columns.position} AS position, ${columns.waits} AS waits, ${activity}`

  const listByIds = SqlSchema.findAll({
    Request: Schema.Array(ThreadId),
    Result: ActiveEventRow,
    execute: (ids) =>
      sql`SELECT ${eventActivity} FROM json_each(${JSON.stringify(ids)}) item
        JOIN threads t ON t.id = item.value`,
  })

  const findEventActivity = SqlSchema.findOne({
    Request: ThreadId,
    Result: ActiveEventRow,
    execute: (id) => sql`SELECT ${eventActivity} FROM threads t WHERE t.id = ${id}`,
  })

  const findActivity = SqlSchema.findOne({
    Request: ThreadId,
    Result: ActivityRow,
    execute: (id) => sql`SELECT ${threadFields}, ${activity} FROM threads t WHERE t.id = ${id}`,
  })

  const find = SqlSchema.findAll({
    Request: Schema.Array(ThreadId),
    Result: SavedThread,
    execute: (ids) => sql`SELECT ${threadFields}, t.speed, t.account,
      ${columns.resume} AS resume, ${columns.readOnly} AS readOnly,
      ${columns.inheritedFrom} AS inheritedFrom, ${columns.inheritedThrough} AS inheritedThrough,
      ${columns.parentCaptain} AS parentCaptain, ${columns.runOrders} AS runOrders,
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
      sideAccess: ThreadRow.fields.sideAccess,
      sideFinishedAt: ThreadRow.fields.sideFinishedAt,
      sequence: Schema.Natural,
      runEvents: Schema.String,
    }),
    execute: (ids) => sql`
      SELECT t.id, t.cwd, t.model, t.thinking, t.speed, t.coordinator,
        ${columns.sideAccess} AS sideAccess, ${columns.sideFinishedAt} AS sideFinishedAt,
        ${lastSequence} AS sequence, ${runEvents} AS runEvents
      FROM threads t WHERE t.id IN ${sql.in(ids)}
    `,
  })

  const revision = SqlSchema.findAll({
    Request: Schema.Array(ThreadId),
    Result: Schema.Struct({ ...SavedRevision.fields, id: ThreadId, cwd: ThreadRow.fields.cwd }),
    execute: (ids) =>
      sql`SELECT t.id, ${lastSequence} AS sequence, t.read_sequence AS readSequence, t.cwd, t.model, t.thinking,
        t.speed, t.account, t.archived_at AS archivedAt, t.coordinator, ${columns.captain} AS captain,
        ${columns.sideAccess} AS sideAccess, ${columns.sideFinishedAt} AS sideFinishedAt,
        ${columns.resume} AS resume, ${columns.waits} AS waits,
        t.title AS savedTitle, t.pinned_at AS pinnedAt,
        ${columns.threadGroup} AS threadGroup, ${columns.lifecycle} AS lifecycle,
        ${projectName} AS projectName
        FROM threads t WHERE t.id IN ${sql.in(ids)}`,
  })

  return {
    starts,
    previews: (keys: ReadonlyArray<ThreadAlertPreviewKey>) =>
      threadAlertPreviews(
        sql,
        sql`${columns.listed} AND ${submitted} AND t.archived_at IS NULL
          AND (t.coordinator IS NULL OR ${columns.sideAccess} IS NOT NULL)`,
        lifecycleTable,
      )(keys),
    list,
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
