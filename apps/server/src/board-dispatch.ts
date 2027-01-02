import { eventWriter } from '@harness/agent-loop/event-writer'
import type { ThreadRequest } from '@harness/agent-loop/thread-requests'
import {
  acceptedEvent,
  deliverySettlement,
  readHistoryRows,
  receiptEvent,
  lifecycleEvent,
} from '@harness/agent-loop/thread-store'
import type { SavedRow } from '@harness/agent-loop/thread-store'
import { BoardError } from '@harness/contracts/board'
import type {
  BoardInvite,
  BoardProposal,
  BoardReceipt,
  ObjectiveId,
} from '@harness/contracts/board'
import { InputId } from '@harness/contracts/ids'
import type { ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Array as Arr, Effect, Equal } from 'effect'
import type { SqlClient } from 'effect/sql'

import { accessBoard } from './board-access.ts'
import type { BoardExecution } from './board-execution.ts'
import { advanceBoard, checkBoardBudget } from './board-journal.ts'
import { proposeTeam } from './board-proposal.ts'
import { jsonDigest } from './json-digest.ts'

export const invitationText =
  'You are invited to work on the shared Board of this group. Read it with board. Share only deliberate findings or tasks. Your reply stays private.'

export const resumedText =
  'The user stopped you and now lets you continue. Read the shared Board with board and check the real state of your work. If you hold a task, claim it again by ID to continue it. Your reply stays private.'

const withdrawnSince = (sql: SqlClient.SqlClient) => sql`
  SELECT MAX(intent.recorded_at) FROM board_invitations i JOIN board_dispatches d USING (input_id)
  JOIN thread_events intent ON intent.thread_id = i.source AND intent.sequence = d.source_sequence
  WHERE i.thread_id = stop.thread_id AND i.retired = 1 AND d.target_sequence >= stop.sequence
`

const userStop = (sql: SqlClient.SqlClient, member: ThreadId) =>
  sql<{ readonly stoppedAt: number }>`
    SELECT MAX(COALESCE(stop.recorded_at, 0), COALESCE((${withdrawnSince(sql)}), 0)) AS stoppedAt
    FROM thread_events stop
    JOIN room_members m ON m.thread_id = stop.thread_id JOIN team_boards b ON b.room = m.room
    WHERE stop.thread_id = ${member} AND ${lifecycleEvent(sql, sql`stop.payload`)}
      AND json_extract(stop.payload, '$._tag') = 'RunCancelled'
      AND json_type(stop.payload, '$.source') IS NULL AND json_type(stop.payload, '$.cause') IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM thread_events q WHERE q.thread_id = stop.thread_id AND q.sequence > stop.sequence
          AND ${receiptEvent(sql, sql`q.payload`)} AND json_extract(q.payload, '$._tag') = 'InputQueued'
          AND json_type(q.payload, '$.origin') IS NULL AND json_type(q.payload, '$.background') IS NULL
      )
      AND NOT EXISTS (
        SELECT 1 FROM thread_events a WHERE a.thread_id = stop.thread_id
          AND a.sequence > stop.sequence AND ${acceptedEvent(sql, sql`a.payload`)}
      )
    ORDER BY stop.sequence DESC LIMIT 1
  `.pipe(Effect.map(([stop]) => stop && { member, stoppedAt: stop.stoppedAt }))

export const memberStopped = (sql: SqlClient.SqlClient, member: ThreadId) =>
  Effect.map(userStop(sql, member), (stop) => stop !== undefined)

export const checkMemberStopped = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  member: ThreadId,
) {
  if (yield* memberStopped(sql, member)) {
    return yield* new BoardError({ reason: 'Stopped' })
  }
})

type Invitation = {
  readonly objective: ObjectiveId
  readonly member: ThreadId
  readonly inputId: InputId
}

type PeerDispatch = {
  readonly intent: ThreadRequest
  readonly closed: boolean
}

export const savedDispatch = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  actor: BoardExecution,
  { objective, member, inputId }: Invitation,
) {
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
      AND i.thread_id = ${member} AND i.objective = ${objective}
      AND (i.retired = 0 OR EXISTS (
        SELECT 1 FROM board_peer_starts WHERE input_id = i.input_id
      ))
  `

  const [intent] = (yield* readHistoryRows(rows, 0)).events

  if (
    intent?._tag !== 'ThreadRequested' ||
    intent.runId !== actor.runId ||
    intent.request !== inputId ||
    intent.target !== member ||
    intent.invitation !== objective
  ) {
    return yield* new BoardError({ reason: 'Denied' })
  }

  return {
    intent,
    closed: rows[0]?.closed === 1,
  } satisfies PeerDispatch
})

export const reserveInvitation = (
  sql: SqlClient.SqlClient,
  { threadId }: BoardExecution,
  invitation: Invitation,
) => sql`
  INSERT INTO board_invitations(input_id, objective, thread_id, source, retired)
  VALUES (${invitation.inputId}, ${invitation.objective}, ${invitation.member}, ${threadId}, 0)
`

export const memberInvitations = (
  { operation }: BoardExecution,
  { objective }: BoardReceipt,
  members: BoardInvite['members'],
) =>
  Arr.map(members, (member): Invitation => ({
    objective,
    member,
    inputId: InputId.make('invitation:' + jsonDigest([operation, member])),
  }))

type Stops = BoardProposal & { readonly _tag: 'Resume' }

const resumeStopped = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  actor: BoardExecution,
  members: Stops['members'],
) {
  const { decisions, messagedAt = 0 } = actor

  const decided = (action: 'Approved' | 'Declined') =>
    decisions.flatMap(({ action: taken, proposal }) =>
      taken === action && proposal._tag === 'Resume' ? proposal.members : [],
    )

  const kept = new Set(decided('Declined').map(({ member }) => member))

  if (members.some(({ member }) => kept.has(member))) {
    return yield* new BoardError({ reason: 'KeptStopped' })
  }

  const approved = decided('Approved')
  const pending = members.filter((stop) => !approved.some((entry) => Equal.equals(entry, stop)))

  if (pending.some(({ stoppedAt }) => stoppedAt >= messagedAt)) {
    return yield* new BoardError({ reason: 'Stopped' })
  }

  return Arr.isArrayNonEmpty(pending)
    ? yield* proposeTeam(sql, actor, { _tag: 'Resume', members: pending })
    : undefined
})

export const invitePeers = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  actor: BoardExecution,
  { members }: BoardInvite,
  toolCallId: ToolCallId,
  capacity: boolean,
) {
  const { objective, room } = yield* accessBoard(sql, actor)

  yield* checkBoardBudget(sql, actor)

  const eligible = yield* sql`
    SELECT 1 FROM room_members m JOIN threads t ON t.id = m.thread_id
    WHERE m.room = ${room} AND t.id IN ${sql.in(members)} AND t.id <> ${actor.threadId}
      AND t.read_only = 0 AND NOT EXISTS (SELECT 1 FROM thread_starts WHERE id = t.id)
  `

  if (!actor.mayCoordinate || eligible.length !== members.length) {
    return yield* new BoardError({ reason: 'Denied' })
  }

  const stops = yield* Effect.forEach(members, (member) => userStop(sql, member))
  const stopped = stops.filter((stop) => stop !== undefined)

  if (Arr.isArrayNonEmpty(stopped)) {
    const question = yield* resumeStopped(sql, actor, stopped)

    if (question) {
      return question
    }
  }

  if (!capacity) {
    return yield* new BoardError({ reason: 'Limit' })
  }

  const receipt = yield* advanceBoard(sql, objective)
  const resumed = new Set(stopped.map(({ member }) => member))

  for (const invitation of memberInvitations(actor, receipt, members)) {
    const { member, inputId } = invitation

    yield* reserveInvitation(sql, actor, invitation)

    yield* saveDispatch(sql, actor, {
      _tag: 'ThreadRequested',
      runId: actor.runId,
      request: inputId,
      target: member,
      toolCallId,
      text: resumed.has(member) ? resumedText : invitationText,
      notify: false,
      invitation: objective,
    })
  }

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
