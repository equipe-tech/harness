import { InputId, ThreadId } from '@harness/contracts/ids'
import { threadTitleLimit } from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'
import { SqlSchema } from 'effect/sql'
import type { SqlClient, Statement } from 'effect/sql'

import { invitationPrefix } from './thread-coordination.ts'
import {
  acceptedEvent,
  deliverySettlement,
  eventTag,
  lifecycleEvent,
  receiptEvent,
  requestedEvent,
} from './thread-event-filters.ts'
import { isInvitation } from './thread-requests.ts'
import type { ThreadRequest } from './thread-requests.ts'
import { ThreadStoreError } from './thread-store-error.ts'
import { answeredWaits, savedWaitCalls } from './workspace-thread-waits.ts'

const table = 'request_waits'

export const insertedField = (path: string) => `json_extract(NEW.payload, '$.${path}')`

const field = insertedField
const outcomePrefix = 'outcome:'
const invitations = invitationPrefix + '*'

export const invitationRequest = (sql: SqlClient.SqlClient) => sql`(
  json_type(payload, '$.invitation') IS NOT NULL OR json_extract(payload, '$.request') GLOB ${invitations}
)`

export const invitationCommands = (sql: SqlClient.SqlClient, id: ThreadId) => sql`
  SELECT json_group_array(name) FROM background_waits
  WHERE thread_id = ${id} AND ready = 1 AND EXISTS (
    SELECT 1 FROM thread_events a INDEXED BY thread_events_accepted_run
    WHERE a.thread_id = background_waits.thread_id AND ${acceptedEvent(sql, sql`a.payload`)}
      AND json_extract(a.payload, '$.runId') = +background_waits.run_id
      AND (json_extract(a.payload, '$.inputId') GLOB ${invitations} OR EXISTS (
        SELECT 1 FROM thread_events INDEXED BY thread_events_input_receipt
        WHERE thread_id = a.thread_id AND ${receiptEvent(sql)}
          AND json_extract(payload, '$.inputId') = json_extract(a.payload, '$.inputId')
          AND (json_type(payload, '$.origin.invitation') IS NOT NULL
            OR json_extract(payload, '$.origin.request') GLOB ${invitations})
      ))
  )
`

export const notificationId = (request: InputId) => InputId.make(outcomePrefix + request)

export const notificationIdSql = (request: string) => `'${outcomePrefix}' || ${request}`

const tableSql = `CREATE TABLE ${table} (
  thread_id TEXT NOT NULL,
  request TEXT NOT NULL,
  target TEXT NOT NULL,
  title TEXT,
  PRIMARY KEY (thread_id, request)
) STRICT, WITHOUT ROWID`

const targetIndexSql = `CREATE INDEX ${table}_target ON ${table} (target)`

export const hasRequestWait = (threadId: string) =>
  `EXISTS (SELECT 1 FROM ${table} WHERE thread_id = ${threadId})`

const hasWait = hasRequestWait('NEW.thread_id')

const tracking = (notify: string) => `CREATE TRIGGER ${table}_track AFTER INSERT ON thread_events
  WHEN CASE WHEN json_valid(NEW.payload) THEN
    CASE ${field('_tag')}
      WHEN 'ThreadRequested' THEN ${notify}
      WHEN 'InputAccepted' THEN ${hasWait}
      WHEN 'ThreadNotificationSkipped' THEN ${hasWait}
    END
  END
  BEGIN
    INSERT OR IGNORE INTO ${table} (thread_id, request, target, title)
      SELECT NEW.thread_id, ${field('request')}, ${field('target')}, ${field('title')}
      WHERE ${field('_tag')} = 'ThreadRequested';
    DELETE FROM ${table} WHERE thread_id = NEW.thread_id AND CASE ${field('_tag')}
      WHEN 'InputAccepted' THEN ${notificationIdSql('request')} = ${field('inputId')}
      WHEN 'ThreadNotificationSkipped' THEN request = ${field('request')}
    END;
  END`

const priorTrigger = tracking(field('notify'))

const triggerSql = tracking(
  `${field('notify')} AND ${field('invitation')} IS NULL AND ${field('request')} NOT GLOB '${invitations}'`,
)

const guards = ['INSERT', 'UPDATE OF thread_id, request'].map((operation) => {
  const name = operation === 'INSERT' ? 'request_waits_insert' : 'request_waits_update'

  return {
    name,
    definition: `CREATE TRIGGER ${name} BEFORE ${operation} ON ${table}
      WHEN NEW.request GLOB '${invitations}' OR (
        SELECT json_type(payload, '$.invitation') IS NOT NULL
        FROM thread_events INDEXED BY thread_events_requests
        WHERE thread_id = NEW.thread_id
          AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag') = 'ThreadRequested' END
          AND json_extract(payload, '$.request') = NEW.request
        ORDER BY sequence DESC LIMIT 1
      )
      BEGIN SELECT RAISE(IGNORE); END`,
  }
})

const objects = [table, `${table}_track`, `${table}_target`, ...guards.map(({ name }) => name)]

const savedDefinitions = (sql: SqlClient.SqlClient) =>
  Effect.map(
    sql<{ readonly definition: string }>`
      SELECT sql AS definition FROM sqlite_schema
      WHERE name IN ${sql.in(objects)}
    `,
    (rows) => new Set(rows.map(({ definition }) => definition)),
  )

export const requestWaitsReady = (sql: SqlClient.SqlClient) =>
  Effect.map(savedDefinitions(sql), (saved) =>
    [tableSql, targetIndexSql, triggerSql, ...guards.map(({ definition }) => definition)].every(
      (definition) => saved.has(definition),
    ),
  )

const dropInvitationWaits = (sql: SqlClient.SqlClient) => sql`
  DELETE FROM request_waits WHERE request GLOB ${invitations} OR EXISTS (
    SELECT 1 FROM thread_events INDEXED BY thread_events_requests
    WHERE thread_id = request_waits.thread_id AND ${requestedEvent(sql)}
      AND json_extract(payload, '$.request') = request_waits.request AND ${invitationRequest(sql)}
  )
`

const dropSettledWaits = (sql: SqlClient.SqlClient) => sql`
  DELETE FROM request_waits WHERE EXISTS (
    SELECT 1 FROM thread_events INDEXED BY thread_events_accepted_run
    WHERE thread_id = request_waits.thread_id AND ${acceptedEvent(sql)}
      AND json_extract(payload, '$.inputId') = ${outcomePrefix} || request_waits.request
  ) OR EXISTS (
    SELECT 1 FROM thread_events INDEXED BY thread_events_delivery_settled_case
    WHERE thread_id = request_waits.thread_id AND ${deliverySettlement(sql)}
      AND ${eventTag(sql)} = 'ThreadNotificationSkipped'
      AND json_extract(payload, '$.request') = request_waits.request
  )
`

const archivedSenders = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  const columns = yield* sql`SELECT 1 FROM pragma_table_info('threads') WHERE name = 'archived_at'`

  return columns.length > 0
    ? sql`SELECT id FROM threads WHERE archived_at IS NOT NULL`
    : sql`SELECT NULL WHERE 0`
})

const saveEarlierWaits = (sql: SqlClient.SqlClient, archived: Statement.Fragment) => sql`
  INSERT OR IGNORE INTO request_waits (thread_id, request, target, title)
  WITH sent AS MATERIALIZED (
    SELECT thread_id, json_extract(payload, '$.request') AS request,
      json_extract(payload, '$.target') AS target, json_extract(payload, '$.title') AS title,
      json_extract(payload, '$.notify') AS notify
    FROM thread_events INDEXED BY thread_events_requests
    WHERE ${requestedEvent(sql)} AND NOT ${invitationRequest(sql)} AND thread_id NOT IN (${archived})
  ), closed AS MATERIALIZED (
    SELECT thread_id, json_extract(payload, '$.request') AS request, MIN(sequence) AS sequence
    FROM thread_events INDEXED BY thread_events_delivery_settled_case
    WHERE ${deliverySettlement(sql)} AND ${eventTag(sql)} = 'ThreadRequestClosed'
    GROUP BY 1, 2
  ), waited AS MATERIALIZED (${savedWaitCalls(sql, sql`SELECT thread_id FROM sent`)}
  ), answered AS MATERIALIZED (${answeredWaits(sql, sql`SELECT thread_id FROM sent`)}
  ), settled AS MATERIALIZED (
    SELECT thread_id, json_extract(payload, '$.request') AS request
    FROM thread_events INDEXED BY thread_events_delivery_settled_case
    WHERE ${deliverySettlement(sql)} AND (${eventTag(sql)} = 'ThreadNotificationSkipped'
      OR json_extract(payload, '$.status') = 'unavailable')
    UNION ALL
    SELECT thread_id, substr(json_extract(payload, '$.inputId'), ${outcomePrefix.length + 1})
    FROM thread_events INDEXED BY thread_events_accepted_run
    WHERE ${acceptedEvent(sql)} AND thread_id IN (SELECT thread_id FROM sent)
      AND json_extract(payload, '$.inputId') GLOB ${notificationId(InputId.make('*'))}
    UNION ALL
    SELECT thread_id, request FROM answered JOIN closed USING (thread_id, request)
    WHERE answered.sequence > closed.sequence
  )
  SELECT DISTINCT thread_id, request, target, title FROM sent
  WHERE (thread_id, request) IN (SELECT thread_id, request FROM waited WHERE parked)
    OR (
      (thread_id, request) NOT IN (SELECT thread_id, request FROM settled)
      AND (notify OR (
        (thread_id, request) IN (SELECT thread_id, request FROM waited)
        AND (thread_id, request) NOT IN (SELECT thread_id, request FROM closed)
      ))
    )
`

const guardWaits = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  saved: ReadonlySet<string>,
) {
  for (const { name, definition } of guards) {
    if (!saved.has(tableSql) || !saved.has(definition)) {
      yield* sql.unsafe(`DROP TRIGGER IF EXISTS ${name}`)

      yield* sql.unsafe(definition)
    }
  }
})

export const installRequestWaits = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  const saved = yield* savedDefinitions(sql)

  if (!saved.has(tableSql)) {
    yield* sql.unsafe(`DROP TABLE IF EXISTS ${table}`)

    yield* sql.unsafe(tableSql)
  }

  if (!saved.has(tableSql) || !saved.has(targetIndexSql)) {
    yield* sql.unsafe(`DROP INDEX IF EXISTS ${table}_target`)

    yield* sql.unsafe(targetIndexSql)
  }

  const repair = !saved.has(tableSql) || !saved.has(triggerSql)

  if (repair || guards.some(({ definition }) => !saved.has(definition))) {
    yield* dropInvitationWaits(sql)
  }

  if (repair) {
    yield* dropSettledWaits(sql)

    if (!saved.has(tableSql) || !saved.has(priorTrigger)) {
      yield* saveEarlierWaits(sql, yield* archivedSenders(sql))
    }

    yield* sql.unsafe(`DROP TRIGGER IF EXISTS ${table}_track`)

    yield* sql.unsafe(triggerSql)
  }

  yield* guardWaits(sql, saved)
})

export const saveRequestWait = (
  sql: SqlClient.SqlClient,
  source: ThreadId,
  intent: ThreadRequest,
) => {
  if (isInvitation(intent)) {
    return Effect.void
  }

  const { request, target, title } = intent

  return sql`
    INSERT OR IGNORE INTO request_waits (thread_id, request, target, title)
    VALUES (${source}, ${request}, ${target}, ${title ?? null})
  `.pipe(Effect.asVoid)
}

const whitespace = `char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197,
  8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279)`

const firstLine = (text: string) => {
  const trimmed = `trim(${text}, ${whitespace})`

  return `substr(${trimmed}, 1, MIN(${threadTitleLimit}, instr(${trimmed} || char(10), char(10)) - 1))`
}

const recipients = `${table} LEFT JOIN main.threads recipient ON recipient.id = ${table}.target`

export const savedNamesSql = (threadId: string) => `
  SELECT COALESCE(NULLIF(recipient.title, ''), NULLIF(${table}.title, ''), ${table}.target) AS name
  FROM ${recipients} WHERE ${table}.thread_id = ${threadId}
`

export const derivedNamesSql = (threadId: string) => `
  SELECT COALESCE(
    NULLIF(recipient.title, ''), NULLIF(${table}.title, ''),
    NULLIF(${firstLine('thread_workspace_state.derived_title')}, ''), ${table}.target
  ) AS name
  FROM ${recipients}
  LEFT JOIN thread_workspace_state ON thread_workspace_state.thread_id = ${table}.target
  WHERE ${table}.thread_id = ${threadId}
`

export const peerNamesSql = (threadId: string) => `
  SELECT CASE WHEN recipient.coordinator IS NULL AND recipient.archived_at IS NULL
    AND COALESCE(recipient.project, recipient.cwd) = (
      SELECT COALESCE(project, cwd) FROM main.threads WHERE id = ${threadId}
    ) AND NOT EXISTS (SELECT 1 FROM thread_starts WHERE id = recipient.id)
  THEN COALESCE(NULLIF(recipient.title, ''), recipient.id) ELSE 'Another thread' END AS name
  FROM ${recipients} WHERE ${table}.thread_id = ${threadId}
`

const awaitedRows = (sql: SqlClient.SqlClient, id: string) => sql`
  SELECT request FROM request_waits WHERE thread_id = ${id} AND request NOT GLOB ${invitations}
`

const owedRows = (sql: SqlClient.SqlClient, id: ThreadId, settled: Statement.Fragment) => sql`
  SELECT json_extract(payload, '$.request') AS request
  FROM thread_events INDEXED BY thread_events_requests
  WHERE thread_id = ${id} AND ${requestedEvent(sql)} AND json_extract(payload, '$.notify') = 1
    AND NOT ${invitationRequest(sql)}
    AND json_extract(payload, '$.request') NOT IN (
      SELECT json_extract(payload, '$.request') FROM ${settled}
      WHERE thread_id = ${id} AND ${eventTag(sql)} = 'ThreadNotificationSkipped'
      UNION ALL
      SELECT substr(json_extract(payload, '$.inputId'), ${outcomePrefix.length + 1})
      FROM thread_events INDEXED BY thread_events_lifecycle
      WHERE thread_id = ${id} AND ${lifecycleEvent(sql)} AND ${eventTag(sql)} = 'InputAccepted'
        AND json_extract(payload, '$.inputId') GLOB ${notificationId(InputId.make('*'))}
    )
`

export const tracksRequestWaits = (sql: SqlClient.SqlClient) =>
  Effect.map(
    sql`SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ${table}`,
    (rows) => rows.length > 0,
  )

export const owesOutcome = (sql: SqlClient.SqlClient, id: ThreadId, settled: Statement.Fragment) =>
  Effect.gen(function* () {
    const rows = yield* (yield* tracksRequestWaits(sql))
      ? awaitedRows(sql, id)
      : owedRows(sql, id, settled)

    return rows.length > 0
  })

export const awaitedRequests = (sql: SqlClient.SqlClient, id: ThreadId) =>
  SqlSchema.findAll({
    Request: ThreadId,
    Result: Schema.Struct({ request: InputId }),
    execute: (source) => awaitedRows(sql, source),
  })(id).pipe(
    Effect.map((rows) => new Set(rows.map(({ request }) => request))),
    Effect.mapError((cause) => new ThreadStoreError({ operation: 'read', cause })),
  )
