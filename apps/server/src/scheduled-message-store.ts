import { threadDatabaseWriter } from '@harness/agent-loop/thread-database'
import { lifecycleEvent } from '@harness/agent-loop/thread-store'
import { InputId, ThreadId } from '@harness/contracts/ids'
import type { RunId } from '@harness/contracts/ids'
import { SubmittedMention } from '@harness/contracts/mention'
import {
  DeliveryFailure,
  DeliveryHold,
  MessageSchedule,
  ScheduledDelivery,
} from '@harness/contracts/scheduled-message'
import type { ScheduledMessage, ScheduleMessage } from '@harness/contracts/scheduled-message'
import { Context, Effect, Layer, Option, Schema } from 'effect'
import { SqlClient } from 'effect/sql'

import { unavailable } from './workspace-unavailable.ts'

const Row = Schema.Struct({
  id: Schema.String,
  thread: ThreadId,
  text: Schema.String,
  mentions: Schema.fromJsonString(Schema.Array(SubmittedMention)),
  schedule: Schema.fromJsonString(MessageSchedule),
  enabled: Schema.BooleanFromBit,
  savedAt: Schema.Int,
  nextAt: Schema.NullOr(Schema.Int),
  waitingAt: Schema.NullOr(Schema.Int),
  waitingFor: Schema.NullOr(DeliveryHold),
  delivery: Schema.NullOr(Schema.fromJsonString(ScheduledDelivery)),
  lastAt: Schema.NullOr(Schema.Int),
  lastStatus: Schema.NullOr(Schema.Literals(['Sent', 'Completed', 'Failed'])),
  lastFailure: Schema.NullOr(DeliveryFailure),
  followed: Schema.NullOr(InputId),
})

export type ScheduledRow = typeof Row.Type

const decodeRow = Schema.decodeUnknownEffect(Row)
const encodeMentions = Schema.encodeSync(Row.fields.mentions)
const encodeSchedule = Schema.encodeSync(Row.fields.schedule)
const encodeDelivery = Schema.encodeSync(Schema.fromJsonString(ScheduledDelivery))

const RunEnd = Schema.Struct({
  tag: Schema.String,
  failure: Schema.NullOr(Schema.String),
})

export type RunEnd = typeof RunEnd.Type

export type RunOutcome = {
  readonly status: 'Completed' | 'Failed'
  readonly failure: DeliveryFailure | null
  readonly settled: boolean
}

const decodeRunEnd = Schema.decodeUnknownOption(RunEnd)

export const scheduledView = (row: ScheduledRow): ScheduledMessage => ({
  id: row.id,
  thread: row.thread,
  text: row.text,
  mentions: row.mentions,
  schedule: row.schedule,
  enabled: row.enabled,
  nextAt: row.nextAt,
  waiting: row.waitingAt === null ? null : { since: row.waitingAt, on: row.waitingFor },
  last:
    row.lastAt === null || row.lastStatus === null
      ? null
      : { at: row.lastAt, status: row.lastStatus, failure: row.lastFailure },
})

const changed = (query: Effect.Effect<ReadonlyArray<unknown>, unknown>) =>
  query.pipe(
    Effect.map((rows) => rows.length > 0),
    Effect.mapError(unavailable),
  )

export const makeScheduledMessageStore = Effect.fnUntraced(function* (database: string) {
  const sql = Context.get(yield* Layer.build(threadDatabaseWriter(database)), SqlClient.SqlClient)

  yield* sql`
    CREATE TABLE IF NOT EXISTS scheduled_messages (
      id TEXT PRIMARY KEY NOT NULL,
      thread_id TEXT NOT NULL,
      text TEXT NOT NULL,
      mentions TEXT NOT NULL,
      schedule TEXT NOT NULL,
      enabled INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      saved_at INTEGER NOT NULL,
      next_at INTEGER,
      waiting_at INTEGER,
      waiting_for TEXT,
      delivery TEXT,
      last_at INTEGER,
      last_status TEXT,
      last_failure TEXT,
      followed TEXT
    ) STRICT, WITHOUT ROWID
  `

  yield* sql`
    CREATE INDEX IF NOT EXISTS scheduled_messages_thread ON scheduled_messages (thread_id)
  `

  yield* sql`
    CREATE TRIGGER IF NOT EXISTS forget_scheduled_messages AFTER DELETE ON threads
    BEGIN
      DELETE FROM scheduled_messages WHERE thread_id = OLD.id;
    END
  `

  const columns = sql.literal(`
    id, thread_id AS thread, text, mentions, schedule, enabled, saved_at AS savedAt,
    next_at AS nextAt, waiting_at AS waitingAt, waiting_for AS waitingFor, delivery,
    last_at AS lastAt, last_status AS lastStatus, last_failure AS lastFailure, followed
  `)

  const decoded = Effect.fnUntraced(function* (rows: ReadonlyArray<{ readonly id?: unknown }>) {
    const found = yield* Effect.forEach(rows, (row) =>
      decodeRow(row).pipe(
        Effect.map(Option.some),
        Effect.catch(() =>
          Effect.logWarning('Skipped an unreadable scheduled message.', { id: row.id }).pipe(
            Effect.as(Option.none<ScheduledRow>()),
          ),
        ),
      ),
    )

    return found.flatMap(Option.toArray)
  })

  const list = sql`
    SELECT ${columns} FROM scheduled_messages ORDER BY created_at DESC, id
  `.pipe(Effect.flatMap(decoded), Effect.mapError(unavailable))

  const pending = (now: number) =>
    sql`
      SELECT ${columns} FROM scheduled_messages
      WHERE (enabled = 1 AND next_at <= ${now}) OR waiting_at IS NOT NULL
        OR delivery IS NOT NULL OR followed IS NOT NULL
      ORDER BY next_at, id
    `.pipe(Effect.flatMap(decoded), Effect.mapError(unavailable))

  const find = (id: string) =>
    sql`SELECT ${columns} FROM scheduled_messages WHERE id = ${id}`.pipe(
      Effect.flatMap(decoded),
      Effect.map((rows) => rows[0]),
      Effect.mapError(unavailable),
    )

  const insert = (message: ScheduleMessage, nextAt: number | null, now: number) =>
    changed(sql`
      INSERT INTO scheduled_messages
        (id, thread_id, text, mentions, schedule, enabled, created_at, saved_at, next_at)
      VALUES (${message.id}, ${message.thread}, ${message.text},
        ${encodeMentions(message.mentions)}, ${encodeSchedule(message.schedule)}, 1,
        ${now}, ${now}, ${nextAt})
      ON CONFLICT (id) DO NOTHING
      RETURNING id
    `)

  const editContent = (
    id: string,
    { text, mentions }: Pick<ScheduleMessage, 'text' | 'mentions'>,
  ) =>
    changed(sql`
      UPDATE scheduled_messages SET text = ${text}, mentions = ${encodeMentions(mentions)}
      WHERE id = ${id} RETURNING id
    `)

  const reschedule = (
    id: string,
    next: {
      readonly schedule: MessageSchedule
      readonly enabled: boolean
      readonly nextAt: number | null
    },
    now: number,
  ) =>
    changed(sql`
      UPDATE scheduled_messages
      SET schedule = ${encodeSchedule(next.schedule)}, enabled = ${next.enabled ? 1 : 0},
        next_at = ${next.nextAt}, waiting_at = NULL, waiting_for = NULL, saved_at = ${now}
      WHERE id = ${id} RETURNING id
    `)

  const sendNow = (id: string, nextAt: number | null, now: number) =>
    changed(sql`
      UPDATE scheduled_messages SET waiting_at = ${now}, next_at = ${nextAt}, saved_at = ${now}
      WHERE id = ${id} AND waiting_at IS NULL AND delivery IS NULL RETURNING id
    `)

  const remove = (id: string) =>
    sql`DELETE FROM scheduled_messages WHERE id = ${id}`.pipe(
      Effect.mapError(unavailable),
      Effect.asVoid,
    )

  const moveSlot = (row: ScheduledRow, nextAt: number, now: number) =>
    changed(sql`
      UPDATE scheduled_messages SET next_at = ${nextAt}, saved_at = ${now}
      WHERE id = ${row.id} AND next_at = ${row.nextAt} RETURNING id
    `)

  const takeSlot = (row: ScheduledRow, slot: number | null, nextAt: number | null, now: number) =>
    changed(
      slot === null
        ? sql`
            UPDATE scheduled_messages
            SET next_at = ${nextAt}, saved_at = ${now}, last_at = ${now},
              last_status = 'Failed', last_failure = 'Missed', followed = NULL
            WHERE id = ${row.id} AND next_at = ${row.nextAt} RETURNING id
          `
        : sql`
            UPDATE scheduled_messages
            SET next_at = ${nextAt}, saved_at = ${now},
              waiting_at = CASE WHEN delivery IS NULL THEN COALESCE(waiting_at, ${slot}) END
            WHERE id = ${row.id} AND next_at = ${row.nextAt} RETURNING id
          `,
    )

  const hold = (row: ScheduledRow, on: DeliveryHold) =>
    changed(sql`
      UPDATE scheduled_messages SET waiting_for = ${on}
      WHERE id = ${row.id} AND waiting_at = ${row.waitingAt} AND waiting_for IS NOT ${on}
      RETURNING id
    `)

  const claim = (row: ScheduledRow, delivery: ScheduledDelivery) =>
    changed(sql`
      UPDATE scheduled_messages
      SET delivery = ${encodeDelivery(delivery)}, waiting_at = NULL, waiting_for = NULL
      WHERE id = ${row.id} AND waiting_at = ${row.waitingAt} AND delivery IS NULL
        AND text = ${row.text} AND mentions = ${encodeMentions(row.mentions)}
      RETURNING id
    `)

  const release = (id: string, delivery: ScheduledDelivery) =>
    changed(sql`
      UPDATE scheduled_messages SET delivery = NULL, waiting_at = ${delivery.slot}
      WHERE id = ${id} AND json_extract(delivery, '$.inputId') = ${delivery.inputId} RETURNING id
    `)

  const sent = (id: string, { inputId }: ScheduledDelivery, now: number) =>
    changed(sql`
      UPDATE scheduled_messages
      SET delivery = NULL, followed = ${inputId}, last_at = ${now},
        last_status = 'Sent', last_failure = NULL
      WHERE id = ${id} AND json_extract(delivery, '$.inputId') = ${inputId} RETURNING id
    `)

  const failed = (id: string, slot: number, failure: DeliveryFailure, stop: boolean, now: number) =>
    changed(sql`
      UPDATE scheduled_messages
      SET delivery = NULL, waiting_at = NULL, waiting_for = NULL, followed = NULL,
        last_at = ${now}, last_status = 'Failed', last_failure = ${failure},
        enabled = CASE WHEN ${stop ? 1 : 0} = 1 THEN 0 ELSE enabled END,
        next_at = CASE WHEN ${stop ? 1 : 0} = 1 THEN NULL ELSE next_at END
      WHERE id = ${id}
        AND (waiting_at = ${slot} OR json_extract(delivery, '$.slot') = ${slot})
      RETURNING id
    `)

  const outcome = (row: ScheduledRow, { status, failure, settled }: RunOutcome) =>
    changed(sql`
      UPDATE scheduled_messages
      SET last_status = ${status}, last_failure = ${failure},
        followed = CASE WHEN ${settled ? 1 : 0} = 1 THEN NULL ELSE followed END
      WHERE id = ${row.id} AND followed = ${row.followed} RETURNING id
    `)

  const runEnd = (thread: ThreadId, run: RunId) =>
    sql`
      SELECT json_extract(payload, '$._tag') AS tag,
        COALESCE(json_extract(payload, '$.failure.reason'), json_extract(payload, '$.reason'))
          AS failure
      FROM thread_events INDEXED BY thread_events_lifecycle
      WHERE thread_id = ${thread} AND ${lifecycleEvent(sql)}
        AND json_extract(payload, '$.runId') = ${run}
      ORDER BY sequence DESC LIMIT 1
    `.pipe(
      Effect.map((rows) => Option.getOrUndefined(decodeRunEnd(rows[0]))),
      Effect.mapError(unavailable),
    )

  return {
    sql,
    list,
    pending,
    find,
    insert,
    editContent,
    reschedule,
    sendNow,
    remove,
    moveSlot,
    takeSlot,
    hold,
    claim,
    release,
    sent,
    failed,
    outcome,
    runEnd,
  }
})
