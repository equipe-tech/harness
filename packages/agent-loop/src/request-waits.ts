import { InputId, ThreadId } from '@harness/contracts/ids'
import { Effect, Schema } from 'effect'
import { SqlSchema } from 'effect/sql'
import type { SqlClient } from 'effect/sql'

import {
  acceptedEvent,
  deliverySettlement,
  eventTag,
  requestedEvent,
} from './thread-event-filters.ts'
import type { ThreadRequest } from './thread-requests.ts'
import { ThreadStoreError } from './thread-store-error.ts'
import { answeredWaits, savedWaitCalls } from './workspace-thread-waits.ts'

const table = 'request_waits'

export const insertedField = (path: string) => `json_extract(NEW.payload, '$.${path}')`

const field = insertedField
const outcomePrefix = 'outcome:'

export const notificationId = (request: InputId) => InputId.make(outcomePrefix + request)

const tableSql = `CREATE TABLE ${table} (
  thread_id TEXT NOT NULL,
  request TEXT NOT NULL,
  target TEXT NOT NULL,
  title TEXT,
  PRIMARY KEY (thread_id, request)
) STRICT, WITHOUT ROWID`

export const hasRequestWait = (threadId: string) =>
  `EXISTS (SELECT 1 FROM ${table} WHERE thread_id = ${threadId})`

const hasWait = hasRequestWait('NEW.thread_id')

const triggerSql = `CREATE TRIGGER ${table}_track AFTER INSERT ON thread_events
  WHEN CASE WHEN json_valid(NEW.payload) THEN
    CASE ${field('_tag')}
      WHEN 'ThreadRequested' THEN ${field('notify')}
      WHEN 'InputAccepted' THEN ${hasWait}
      WHEN 'ThreadNotificationSkipped' THEN ${hasWait}
    END
  END
  BEGIN
    INSERT OR IGNORE INTO ${table} (thread_id, request, target, title)
      SELECT NEW.thread_id, ${field('request')}, ${field('target')}, ${field('title')}
      WHERE ${field('_tag')} = 'ThreadRequested';
    DELETE FROM ${table} WHERE thread_id = NEW.thread_id AND CASE ${field('_tag')}
      WHEN 'InputAccepted' THEN '${outcomePrefix}' || request = ${field('inputId')}
      WHEN 'ThreadNotificationSkipped' THEN request = ${field('request')}
    END;
  END`

const savedDefinitions = (sql: SqlClient.SqlClient) =>
  Effect.map(
    sql<{ readonly definition: string }>`
      SELECT sql AS definition FROM sqlite_schema WHERE name IN (${table}, ${`${table}_track`})
    `,
    (rows) => new Set(rows.map(({ definition }) => definition)),
  )

export const requestWaitsReady = (sql: SqlClient.SqlClient) =>
  Effect.map(savedDefinitions(sql), (saved) =>
    [tableSql, triggerSql].every((definition) => saved.has(definition)),
  )

const saveEarlierWaits = (sql: SqlClient.SqlClient) => sql`
  INSERT INTO request_waits (thread_id, request, target, title)
  WITH sent AS MATERIALIZED (
    SELECT thread_id, json_extract(payload, '$.request') AS request,
      json_extract(payload, '$.target') AS target, json_extract(payload, '$.title') AS title,
      json_extract(payload, '$.notify') AS notify
    FROM thread_events INDEXED BY thread_events_requests
    WHERE ${requestedEvent(sql)}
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

export const installRequestWaits = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  const saved = yield* savedDefinitions(sql)

  if (!saved.has(tableSql)) {
    yield* sql.unsafe(`DROP TABLE IF EXISTS ${table}`)

    yield* sql.unsafe(tableSql)

    yield* saveEarlierWaits(sql)
  }

  if (!saved.has(triggerSql)) {
    yield* sql.unsafe(`DROP TRIGGER IF EXISTS ${table}_track`)

    yield* sql.unsafe(triggerSql)
  }
})

export const saveRequestWait = (
  sql: SqlClient.SqlClient,
  source: ThreadId,
  { request, target, title }: ThreadRequest,
) =>
  sql`
    INSERT OR IGNORE INTO request_waits (thread_id, request, target, title)
    VALUES (${source}, ${request}, ${target}, ${title ?? null})
  `.pipe(Effect.asVoid)

export const awaitedNamesSql = (threadId: string) => `
  SELECT COALESCE(
    NULLIF(recipient.title, ''), NULLIF(${table}.title, ''),
    NULLIF(trim(substr(thread_workspace_state.derived_title, 1, 80)), ''), ${table}.target
  ) AS name
  FROM ${table} LEFT JOIN main.threads recipient ON recipient.id = ${table}.target
  LEFT JOIN thread_workspace_state ON thread_workspace_state.thread_id = ${table}.target
  WHERE ${table}.thread_id = ${threadId}
`

export const awaitedRequests = (sql: SqlClient.SqlClient, id: ThreadId) =>
  SqlSchema.findAll({
    Request: ThreadId,
    Result: Schema.Struct({ request: InputId }),
    execute: (source) => sql`SELECT request FROM request_waits WHERE thread_id = ${source}`,
  })(id).pipe(
    Effect.map((rows) => new Set(rows.map(({ request }) => request))),
    Effect.mapError((cause) => new ThreadStoreError({ operation: 'read', cause })),
  )
