import { eventWriter } from '@harness/agent-loop/event-writer'
import type { ThreadRequest } from '@harness/agent-loop/thread-requests'
import { deliverySettlement, readHistoryRows, receiptEvent } from '@harness/agent-loop/thread-store'
import type { SavedRow } from '@harness/agent-loop/thread-store'
import { BoardError } from '@harness/contracts/board'
import type { BoardInvitation, BoardReceipt } from '@harness/contracts/board'
import type { InputId, ToolCallId } from '@harness/contracts/ids'
import { Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

import type { BoardExecution } from './board-execution.ts'
import { reserveMember } from './board-journal.ts'

const invitationText =
  'You are invited to work on a shared objective. Read it with board. Share only deliberate findings or tasks. Your reply stays private.'

type PeerDispatch = {
  readonly receipt: BoardReceipt & { readonly inputId: InputId }
  readonly intent: ThreadRequest
  readonly closed: boolean
}

export const savedDispatch = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  actor: BoardExecution,
  invitation: BoardInvitation,
  receipt: BoardReceipt,
) {
  const { inputId } = receipt

  if (!inputId || receipt.objective !== invitation.objective) {
    return yield* new BoardError({ reason: 'Unavailable' })
  }

  const rows = yield* sql<SavedRow & { readonly closed: number }>`
    SELECT e.sequence, e.recorded_at AS recordedAt, e.payload, e.output_zstd, i.retired OR EXISTS (
      SELECT 1 FROM thread_events
      WHERE thread_id = i.source AND sequence > d.source_sequence AND ${deliverySettlement(sql)}
        AND json_extract(payload, '$._tag') = 'ThreadRequestClosed'
        AND json_extract(payload, '$.request') = i.input_id
    ) AS closed
    FROM board_dispatches d JOIN board_invitations i USING (input_id)
    JOIN thread_events e ON e.thread_id = i.source AND e.sequence = d.source_sequence
    WHERE i.input_id = ${inputId} AND i.source = ${actor.threadId}
      AND i.thread_id = ${invitation.member} AND i.objective = ${invitation.objective}
      AND (i.retired = 0 OR EXISTS (
        SELECT 1 FROM board_peer_starts WHERE input_id = i.input_id
      ))
  `

  const [intent] = (yield* readHistoryRows(rows, 0)).events

  if (
    intent?._tag !== 'ThreadRequested' ||
    intent.runId !== actor.runId ||
    intent.request !== inputId ||
    intent.target !== invitation.member ||
    intent.invitation !== invitation.objective
  ) {
    return yield* new BoardError({ reason: 'Denied' })
  }

  return {
    receipt: { ...receipt, inputId },
    intent,
    closed: rows[0]?.closed === 1,
  } satisfies PeerDispatch
})

export const dispatchPeer = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  actor: BoardExecution,
  invitation: BoardInvitation,
  toolCallId: ToolCallId,
  capacity: boolean,
) {
  if (!capacity) {
    return yield* new BoardError({ reason: 'Limit' })
  }

  const receipt = yield* reserveMember(sql, actor, invitation)
  const { member: target, objective } = invitation
  const { inputId: request } = receipt

  yield* saveDispatch(sql, actor, {
    _tag: 'ThreadRequested',
    runId: actor.runId,
    request,
    target,
    toolCallId,
    text: invitationText,
    notify: false,
    invitation: objective,
  })

  return receipt
})

export const saveDispatch = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  actor: BoardExecution,
  intent: Omit<ThreadRequest, 'sequence' | 'recordedAt'>,
) {
  const { target, request } = intent
  const event = yield* eventWriter(sql)(actor.threadId, intent)

  const [saved] = yield* sql`
    INSERT INTO board_dispatches(input_id, source_sequence, target_sequence)
    SELECT ${request}, ${event.sequence},
      (SELECT COALESCE(MAX(sequence), 0) FROM thread_events WHERE thread_id = ${target})
    WHERE NOT EXISTS (
      SELECT 1 FROM thread_events WHERE thread_id = ${target} AND ${receiptEvent(sql)}
        AND json_extract(payload, '$.inputId') = ${request}
    )
    RETURNING input_id
  `

  if (!saved) {
    return yield* new BoardError({ reason: 'Conflict' })
  }
})

export const dispatchSchema = [
  `CREATE TABLE IF NOT EXISTS board_dispatches (
    input_id TEXT PRIMARY KEY NOT NULL REFERENCES board_invitations(input_id),
    source_sequence INTEGER NOT NULL, target_sequence INTEGER NOT NULL
  ) STRICT, WITHOUT ROWID`,
  `CREATE TRIGGER IF NOT EXISTS board_reserve_input BEFORE INSERT ON thread_events
    WHEN CASE WHEN json_valid(NEW.payload) THEN
      json_extract(NEW.payload, '$._tag') IN ('InputQueued', 'QuestionAnswered')
      AND json_extract(NEW.payload, '$.inputId') GLOB 'invitation:*' END
    BEGIN
      SELECT RAISE(ABORT, 'Reserved Board input')
        FROM board_dispatches d JOIN board_invitations i USING (input_id)
        WHERE i.input_id = json_extract(NEW.payload, '$.inputId') AND i.thread_id = NEW.thread_id AND (
          json_extract(NEW.payload, '$.origin.invitation') IS NOT i.objective
          OR json_extract(NEW.payload, '$.origin.kind') IS NOT 'Request'
          OR json_extract(NEW.payload, '$.origin.thread') IS NOT i.source
          OR json_extract(NEW.payload, '$.origin.request') IS NOT i.input_id
        );
    END`,
  `CREATE TRIGGER IF NOT EXISTS board_bind_delivery AFTER INSERT ON thread_events
    WHEN CASE WHEN json_valid(NEW.payload) THEN
      json_extract(NEW.payload, '$._tag') = 'InputAccepted'
      AND json_extract(NEW.payload, '$.inputId') GLOB 'invitation:*' END
    BEGIN
      INSERT INTO board_runs(thread_id, run_id, objective, input_id, revoked)
      SELECT NEW.thread_id, json_extract(NEW.payload, '$.runId'), i.objective, json_extract(NEW.payload, '$.inputId'), 0
      FROM thread_events q JOIN board_dispatches d ON d.input_id = json_extract(q.payload,'$.origin.request')
      JOIN board_invitations i ON i.input_id = d.input_id AND i.thread_id = NEW.thread_id AND i.retired = 0
      WHERE q.thread_id = NEW.thread_id AND q.sequence BETWEEN d.target_sequence + 1 AND NEW.sequence - 1
        AND CASE WHEN json_valid(q.payload) THEN json_extract(q.payload,'$._tag') IN ('InputQueued','QuestionAnswered') END
        AND json_extract(q.payload, '$.inputId') = json_extract(NEW.payload, '$.inputId')
        AND json_extract(q.payload, '$.origin.invitation') = i.objective
        AND json_extract(q.payload, '$.origin.thread') = i.source;
    END`,
]
