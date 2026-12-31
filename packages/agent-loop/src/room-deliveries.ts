import { InputId, ThreadId } from '@harness/contracts/ids'
import { SubmittedMention } from '@harness/contracts/mention'
import { RoomId, RoomPostId } from '@harness/contracts/room'
import type { RoomDelivery } from '@harness/contracts/room'
import { Array as Arr, Effect, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'

import { WriterOperation } from './database-statements.ts'
import { resetRoomBudget } from './room-wakes.ts'
import { receiptEvent } from './thread-event-filters.ts'

type Sql = SqlClient.SqlClient

export const roomMarks = Schema.fromJsonString(Schema.Array(SubmittedMention))

export const insertRoomDeliveries = (
  sql: Sql,
  room: RoomId,
  sequence: number,
  recipients: ReadonlyArray<ThreadId>,
  inputId: (thread: ThreadId) => InputId,
  now: number,
) => {
  const rows = recipients.map((thread) => ({
    room,
    sequence,
    thread_id: thread,
    input_id: inputId(thread),
    state: 'Sending',
    requested_at: now,
  }))

  return Arr.isArrayNonEmpty(rows)
    ? Effect.asVoid(sql`INSERT INTO room_deliveries ${sql.insert(rows)}`)
    : Effect.void
}

export const resendRoomDeliveries = Effect.fnUntraced(function* (
  sql: Sql,
  room: RoomId,
  sequence: number,
  now: number,
) {
  const sent = yield* sql`
    UPDATE room_deliveries SET state = 'Sending', requested_at = ${now}, reason = NULL
    WHERE room = ${room} AND sequence = ${sequence}
      AND state IN ('Left', 'Question', 'Failed') AND reason IS NOT 'Withdrawn'
      AND thread_id IN (SELECT thread_id FROM room_members WHERE room = ${room})
    RETURNING thread_id
  `

  return sent.length ? (yield* resetRoomBudget(sql, room, now)).met : []
})

export const pendingRoomDeliveries = (sql: Sql) =>
  sql<{ readonly thread: ThreadId }>`
    SELECT DISTINCT thread_id AS thread FROM room_deliveries WHERE state = 'Sending' ORDER BY thread_id
  `.pipe(Effect.map((rows) => rows.map(({ thread }) => thread)))

const Pending = Schema.Struct({
  room: RoomId,
  sequence: Schema.Natural,
  thread: ThreadId,
  post: RoomPostId,
  inputId: InputId,
  requestedAt: Schema.Natural,
  text: Schema.NonEmptyString,
  marks: roomMarks,
})

const decodePending = Schema.decodeUnknownEffect(Schema.Array(Pending))

export const queuedRoomDeliveries = (sql: Sql, since: number) =>
  sql`
    SELECT d.room, d.sequence, d.thread_id AS thread, p.id AS post, d.input_id AS inputId,
      d.requested_at AS requestedAt, p.text, p.marks
    FROM room_deliveries d INDEXED BY room_deliveries_sent
    JOIN threads t ON t.id = d.thread_id
    JOIN room_posts p USING (room, sequence)
    WHERE d.state = 'Sent' AND d.requested_at >= ${since}
      AND t.archived_at IS NULL AND t.coordinator IS NULL AND t.read_only = 0
      AND NOT EXISTS (SELECT 1 FROM thread_starts WHERE id = t.id)
      AND NOT EXISTS (
        SELECT 1 FROM projects WHERE path = COALESCE(t.project, t.cwd) AND removed_at IS NOT NULL
      )
      AND EXISTS (
        SELECT 1 FROM thread_events q INDEXED BY thread_events_input_receipt
        WHERE q.thread_id = d.thread_id AND ${receiptEvent(sql, sql`q.payload`)}
          AND json_extract(q.payload, '$.inputId') = +d.input_id
          AND json_extract(q.payload, '$._tag') = 'InputQueued'
          AND NOT EXISTS (
            SELECT 1 FROM thread_events WHERE thread_id = q.thread_id AND sequence > q.sequence
              AND CASE WHEN json_valid(payload) THEN
                json_extract(payload, '$._tag') = 'ProviderAccountChanged' OR (
                  json_extract(payload, '$._tag') IN ('InputAccepted', 'InputWithdrawn')
                  AND json_extract(payload, '$.inputId') = d.input_id
                )
              END
          )
      )
    ORDER BY d.requested_at, d.sequence
  `.pipe(Effect.flatMap(decodePending))

export const nextRoomDelivery = (sql: Sql, thread: ThreadId) =>
  sql`
    SELECT d.room, d.sequence, d.thread_id AS thread, p.id AS post, d.input_id AS inputId,
      d.requested_at AS requestedAt, p.text, p.marks
    FROM room_deliveries d JOIN room_posts p USING (room, sequence)
    WHERE d.thread_id = ${thread} AND d.state = 'Sending'
    ORDER BY d.requested_at, d.sequence LIMIT 1
  `.pipe(
    Effect.flatMap(decodePending),
    Effect.map(([row]) => row),
  )

export type RoomDeliveryGuard = Pick<
  typeof Pending.Type,
  'room' | 'thread' | 'inputId' | 'requestedAt'
>

export const roomDeliverySql = `
  SELECT 1 FROM room_deliveries d
  JOIN room_members m USING (room, thread_id)
  JOIN rooms r ON r.id = m.room
  WHERE d.room = ? AND d.thread_id = ? AND d.input_id = ? AND d.requested_at = ?
    AND d.state = 'Sending'
    AND NOT EXISTS (SELECT 1 FROM projects WHERE path = r.project AND removed_at IS NOT NULL)
`

export const roomDeliveryBindings = ({ room, thread, inputId, requestedAt }: RoomDeliveryGuard) => [
  room,
  thread,
  inputId,
  requestedAt,
]

export const roomDeliveryMember = (sql: Sql, row: RoomDeliveryGuard) =>
  sql.unsafe(roomDeliverySql, roomDeliveryBindings(row)).pipe(Effect.map((rows) => rows.length > 0))

export const preserveRoomReceipts = (sql: Sql, removed: ReadonlyArray<ThreadId>) => sql`
  WITH queued AS (
    SELECT d.room, d.sequence, d.thread_id, d.input_id, (
      SELECT sequence FROM thread_events INDEXED BY thread_events_input_receipt
      WHERE thread_id = d.thread_id AND ${receiptEvent(sql)}
        AND json_extract(payload, '$.inputId') = +d.input_id
        AND json_extract(payload, '$._tag') = 'InputQueued'
      ORDER BY sequence LIMIT 1
    ) AS queued_at
    FROM room_deliveries d
    WHERE d.state = 'Sending' AND d.thread_id IN ${sql.in(removed)}
  ), receipts AS (
    SELECT room, sequence, thread_id, (
      SELECT json_extract(payload, '$._tag') FROM thread_events
      WHERE thread_id = queued.thread_id AND sequence > queued.queued_at
        AND CASE WHEN json_valid(payload) THEN
          json_extract(payload, '$.inputId') = queued.input_id
          AND json_extract(payload, '$._tag') IN ('InputAccepted', 'InputWithdrawn')
        END
      ORDER BY sequence LIMIT 1
    ) AS outcome
    FROM queued WHERE queued_at IS NOT NULL
  )
  UPDATE room_deliveries AS d
  SET state = CASE WHEN outcome = 'InputWithdrawn' THEN 'Failed' ELSE 'Sent' END,
    reason = CASE WHEN outcome = 'InputWithdrawn' THEN 'Withdrawn' END
  FROM receipts
  WHERE d.room = receipts.room AND d.sequence = receipts.sequence AND d.thread_id = receipts.thread_id
`

export const finishRoomDelivery = (
  sql: Sql,
  row: typeof Pending.Type,
  result:
    | { state: 'Sent' | 'Left' | 'Question' }
    | { state: 'Failed'; reason: NonNullable<RoomDelivery['reason']> },
) =>
  sql`
    UPDATE room_deliveries
    SET state = ${result.state}, reason = ${result.state === 'Failed' ? result.reason : null}
    WHERE room = ${row.room} AND sequence = ${row.sequence} AND thread_id = ${row.thread}
      AND requested_at = ${row.requestedAt} AND state = 'Sending'
    RETURNING thread_id
  `.pipe(
    Effect.map((rows) => rows.length > 0),
    Effect.provideService(WriterOperation, 'Room'),
  )
