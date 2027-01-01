import { projectThreadStatus } from '@harness/agent-loop/thread-status'
import {
  isReaderAdmissionFailure,
  participantKey,
  receiptEvent,
} from '@harness/agent-loop/thread-store'
import { NoticeId, ThreadId } from '@harness/contracts/ids'
import type {
  ParticipantMessage,
  ParticipantView,
  ShareParticipantAnswer,
} from '@harness/contracts/participants'
import { ThreadSequence } from '@harness/contracts/thread-event'
import { SubmitThreadInput, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Array as Arr, Effect, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'

import { latestRunEvents } from './coordination-progress.ts'
import { jsonDigest } from './json-digest.ts'
import { participantStates } from './participant-view-events.ts'
import { readRules } from './thread-rules.ts'
import { unavailable } from './workspace-unavailable.ts'

const coordinator = (sql: SqlClient.SqlClient) => sql`
  t.coordinator IS NULL AND t.side_access IS NULL AND t.read_only = 0
    AND NOT EXISTS (SELECT 1 FROM thread_starts WHERE id = t.id)
`

const visibleLinks = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  conversation: ThreadId,
) {
  const [owner] = yield* sql<{
    readonly project: string
    readonly history: number
    readonly suspended: number
  }>`
    SELECT COALESCE(t.project, t.cwd) AS project,
      EXISTS (SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'thread_events') AS history,
      t.archived_at IS NOT NULL OR EXISTS (
        SELECT 1 FROM projects WHERE path = COALESCE(t.project, t.cwd) AND removed_at IS NOT NULL
      ) AS suspended
    FROM threads t WHERE t.id = ${conversation} AND ${coordinator(sql)}
  `

  if (!owner) {
    return yield* new WorkspaceError({ reason: 'NotFound' })
  }

  if (owner.suspended) {
    return null
  }

  const peers = yield* sql<{ readonly id: ThreadId; readonly origin: number }>`
    SELECT t.id, link.origin FROM (
      SELECT participant AS peer, 0 AS origin FROM thread_participants WHERE conversation = ${conversation}
      UNION ALL
      SELECT conversation, 1 FROM thread_participants WHERE participant = ${conversation}
    ) link CROSS JOIN threads t ON t.id = link.peer
    WHERE t.id <> ${conversation} AND t.archived_at IS NULL AND ${coordinator(sql)}
      AND COALESCE(t.project, t.cwd) = ${owner.project}
    ORDER BY t.id
  `

  const { rules } = yield* readRules(sql)

  return {
    collaboration: rules.coordination,
    history: owner.history,
    origin: peers.find(({ origin }) => origin)?.id,
    participants: peers.filter(({ origin }) => !origin).map(({ id }) => id),
  }
})

const requireVisible = <A, E>(read: Effect.Effect<A | null, E>) =>
  read.pipe(
    Effect.filterOrFail(
      (value) => value !== null,
      () => new WorkspaceError({ reason: 'NotFound' }),
    ),
  )

export const participantLinks = (sql: SqlClient.SqlClient, conversation: ThreadId) =>
  requireVisible(visibleLinks(sql, conversation))

const decodeDirected = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      participant: ThreadId,
      inputId: SubmitThreadInput.fields.inputId,
      text: SubmitThreadInput.fields.text,
      at: Schema.Natural,
      sequence: ThreadSequence,
    }),
  ),
)

type State = Effect.Success<ReturnType<typeof participantStates>>[number]

const closed = {
  completed: 'Completed',
  cancelled: 'Cancelled',
  paused: 'Paused',
  taken_over: 'TakenOver',
  unavailable: 'Failed',
  failed: 'Failed',
} as const

const outcome = (state: State): Pick<ParticipantMessage, 'state' | 'answer'> => {
  switch (state._tag) {
    case 'Queued':
      return { state: 'Queued' }
    case 'Held':
      return { state: 'Waiting' }
    case 'Running':
      return { state: state.asking ? 'Waiting' : 'Running' }
    case 'ThreadRequestClosed':
      return {
        state: closed[state.status],
        ...(state.status === 'completed' && state.answer && { answer: state.answer }),
      }
  }
}

const directedInput = (sql: SqlClient.SqlClient, conversation: ThreadId) => sql`
  CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag') = 'InputQueued'
    AND json_type(payload, '$.conversation') = 'text' END
  AND json_extract(payload, '$.conversation') = ${conversation}
  AND json_type(payload, '$.origin') IS NULL AND json_type(payload, '$.background') IS NULL
  AND json_type(payload, '$.continuation') IS NULL
`

export const participantAnswer = (
  sql: SqlClient.SqlClient,
  { conversation, participant, inputId }: ShareParticipantAnswer,
): Effect.Effect<string, WorkspaceError> =>
  Effect.gen(function* () {
    const links = yield* participantLinks(sql, conversation)

    if (!links.collaboration) {
      return yield* new WorkspaceError({ reason: 'Unauthorized' })
    }

    if (!links.history || !links.participants.includes(participant)) {
      return yield* new WorkspaceError({ reason: 'NotFound' })
    }

    const [queued] = yield* sql<{ readonly sequence: number }>`
      SELECT sequence FROM thread_events INDEXED BY thread_events_input_receipt
      WHERE thread_id = ${participant} AND ${receiptEvent(sql)}
        AND json_extract(payload, '$.inputId') = ${inputId} AND ${directedInput(sql, conversation)}
      ORDER BY sequence LIMIT 1
    `

    if (!queued) {
      return yield* new WorkspaceError({ reason: 'NotFound' })
    }

    const [state] = yield* participantStates(sql, [
      { participant, inputId, sequence: queued.sequence },
    ])

    const answer = state && outcome(state).answer

    return answer || (yield* new WorkspaceError({ reason: 'NotFound' }))
  }).pipe(
    sql.withTransaction,
    Effect.mapError((error) => (error instanceof WorkspaceError ? error : unavailable())),
  )

export const participantNoticeId = ({
  conversation,
  participant,
  inputId,
}: ShareParticipantAnswer) =>
  NoticeId.make('participant-answer:' + jsonDigest([conversation, participant, inputId]))

const withSharedAnswers = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  conversation: ThreadId,
  messages: ReadonlyArray<ParticipantMessage>,
) {
  const id = ({ participant, inputId }: ParticipantMessage) =>
    participantNoticeId({ conversation, participant, inputId })

  const notices = messages.flatMap((message) => (message.answer ? [id(message)] : []))

  if (!notices.length) {
    return messages
  }

  const rows = yield* sql<{ readonly notice: NoticeId }>`
    SELECT ${participantKey(sql)} AS notice FROM thread_events INDEXED BY thread_events_conversation
    WHERE ${participantKey(sql)} IS NOT NULL AND ${participantKey(sql)} IN ${sql.in(notices)}
      AND thread_id = ${conversation} AND json_extract(payload, '$._tag') = 'ThreadNoticeQueued'
  `

  const shared = new Set(rows.map(({ notice }) => notice))

  return messages.map((message) =>
    message.answer && shared.has(id(message)) ? { ...message, shared: true as const } : message,
  )
})

const messages = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  conversation: ThreadId,
  participants: ReadonlyArray<ThreadId>,
  isRunning: ((id: ThreadId) => boolean) | undefined,
) {
  const active = isRunning && new Set(participants.filter(isRunning))

  const rows = yield* sql`
    SELECT thread_id AS participant, sequence, COALESCE(recorded_at, 0) AS at,
      json_extract(payload, '$.inputId') AS inputId, json_extract(payload, '$.text') AS text
    FROM thread_events INDEXED BY thread_events_conversation
    WHERE ${participantKey(sql)} IS NOT NULL AND ${participantKey(sql)} = ${conversation}
      AND ${directedInput(sql, conversation)} AND thread_id IN ${sql.in(participants)}
    ORDER BY recorded_at DESC, sequence DESC, thread_id DESC LIMIT 50
  `

  const directed = yield* decodeDirected(rows)

  if (directed.length === 0) {
    return []
  }

  const states = yield* participantStates(sql, directed)

  const view = yield* Effect.forEach(
    directed,
    Effect.fnUntraced(function* ({ participant, inputId, text, at }, index) {
      const result = outcome(Arr.getUnsafe(states, index))

      if (
        result.state === 'Running' &&
        isRunning &&
        !active?.has(participant) &&
        !isRunning(participant)
      ) {
        const events = yield* latestRunEvents(sql, participant)

        if (projectThreadStatus(events, 0, isRunning(participant)).status === 'Failed') {
          return { participant, inputId, text, at, state: 'Failed' as const }
        }
      }

      return { participant, inputId, text, at, ...result }
    }),
  )

  return yield* withSharedAnswers(sql, conversation, view.reverse())
})

export const refreshParticipantView = (
  sql: SqlClient.SqlClient,
  conversation: ThreadId,
  isRunning?: (id: ThreadId) => boolean,
  rosterOnly = false,
): Effect.Effect<ParticipantView | null, WorkspaceError> =>
  Effect.gen(function* () {
    const links = yield* visibleLinks(sql, conversation)

    if (!links) {
      return null
    }

    const { history, origin, participants, collaboration } = links

    return {
      conversation,
      ...(origin && { origin }),
      participants,
      collaboration,
      messages:
        !rosterOnly && history && participants.length
          ? yield* messages(sql, conversation, participants, isRunning)
          : [],
    }
  }).pipe(
    sql.withTransaction,
    Effect.mapError((error) => {
      if (isReaderAdmissionFailure(error)) {
        return new WorkspaceError({ reason: 'Busy' })
      }

      return error instanceof WorkspaceError ? error : unavailable()
    }),
  )

export const participantView = (...request: Parameters<typeof refreshParticipantView>) =>
  requireVisible(refreshParticipantView(...request))
