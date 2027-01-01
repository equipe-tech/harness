import { Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

import { participantKey } from './thread-event-filters.ts'

const table = 'pending_participant_inputs'

const tableSql = `CREATE TABLE ${table} (
  thread_id TEXT NOT NULL,
  input_id TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  PRIMARY KEY (thread_id, input_id)
) STRICT, WITHOUT ROWID`

const directed = (payload: string) => `CASE WHEN json_valid(${payload}) THEN
    json_extract(${payload}, '$._tag') = 'InputQueued'
    AND json_type(${payload}, '$.conversation') = 'text'
    AND json_type(${payload}, '$.origin') IS NULL AND json_type(${payload}, '$.background') IS NULL
    AND json_type(${payload}, '$.continuation') IS NULL
    AND json_type(${payload}, '$.inputId') = 'text' AND json_extract(${payload}, '$.inputId') <> ''
  END`

const settlement = (payload: string) => `CASE WHEN json_valid(${payload}) THEN
    json_extract(${payload}, '$._tag') IN ('InputAccepted', 'InputWithdrawn') ELSE 1 END`

const inputKey = (payload: string) =>
  `CASE WHEN json_valid(${payload}) THEN NULLIF(json_extract(${payload}, '$.inputId'), '') ELSE '' END`

const triggers = [
  {
    name: `${table}_queue`,
    definition: `CREATE TRIGGER ${table}_queue AFTER INSERT ON thread_events
      WHEN ${directed('NEW.payload')}
      BEGIN
        INSERT OR IGNORE INTO ${table} (thread_id, input_id, sequence)
        VALUES (NEW.thread_id, json_extract(NEW.payload, '$.inputId'), NEW.sequence);
      END`,
  },
  {
    name: `${table}_settle`,
    definition: `CREATE TRIGGER ${table}_settle AFTER INSERT ON thread_events
      WHEN ${settlement('NEW.payload')}
      BEGIN
        DELETE FROM ${table} WHERE thread_id = NEW.thread_id AND input_id = ${inputKey('NEW.payload')}
          AND sequence < NEW.sequence;
        DELETE FROM ${table} WHERE NOT json_valid(NEW.payload) AND thread_id = NEW.thread_id
          AND sequence < NEW.sequence;
      END`,
  },
  {
    name: `${table}_forget`,
    definition: `CREATE TRIGGER ${table}_forget AFTER DELETE ON thread_events
      WHEN ${directed('OLD.payload')}
      BEGIN
        DELETE FROM ${table} WHERE thread_id = OLD.thread_id AND input_id = json_extract(OLD.payload, '$.inputId')
          AND sequence = OLD.sequence;
      END`,
  },
]

export const participantReceiptsReady = (sql: SqlClient.SqlClient) =>
  Effect.map(
    sql<{ readonly definition: string }>`
      SELECT sql AS definition FROM sqlite_schema
      WHERE name IN ${sql.in([table, ...triggers.map(({ name }) => name)])}
    `,
    (rows) => {
      const saved = new Set(rows.map(({ definition }) => definition))

      return saved.has(tableSql) && triggers.every(({ definition }) => saved.has(definition))
    },
  )

const backfill = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  yield* sql`
    INSERT OR IGNORE INTO pending_participant_inputs (thread_id, input_id, sequence)
    SELECT thread_id, json_extract(payload, '$.inputId'), sequence
    FROM thread_events INDEXED BY thread_events_conversation
    WHERE ${participantKey(sql)} IS NOT NULL AND ${sql.literal(directed('payload'))}
  `

  if (!(yield* sql`SELECT 1 FROM pending_participant_inputs LIMIT 1`).length) {
    return
  }

  yield* sql`
    CREATE INDEX participant_receipt_backfill ON thread_events
      (thread_id, ${sql.literal(inputKey('payload'))}, sequence)
    WHERE ${sql.literal(settlement('payload'))}
  `

  yield* sql`
    DELETE FROM pending_participant_inputs AS queued WHERE EXISTS (
      SELECT 1 FROM thread_events INDEXED BY participant_receipt_backfill
      WHERE thread_id = queued.thread_id AND ${sql.literal(settlement('payload'))}
        AND ${sql.literal(inputKey('payload'))} IN (queued.input_id, '') AND sequence > queued.sequence
    )
  `

  yield* sql`DROP INDEX participant_receipt_backfill`
})

export const installParticipantReceipts = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  if (yield* participantReceiptsReady(sql)) {
    return
  }

  for (const { name } of triggers) {
    yield* sql`DROP TRIGGER IF EXISTS ${sql(name)}`
  }

  yield* sql`DROP TABLE IF EXISTS pending_participant_inputs`

  yield* sql.unsafe(tableSql)

  yield* backfill(sql)

  for (const { definition } of triggers) {
    yield* sql.unsafe(definition)
  }
})
