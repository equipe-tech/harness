import type { ObjectiveId } from '@harness/contracts/board'
import type { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'

import {
  cancelledByUser,
  savedAccepted,
  savedReceipt,
  settledDelivery,
} from './thread-event-filters.ts'

type Write = { readonly threadId: ThreadId; readonly events: ReadonlyArray<ThreadEventData> }

export type CoordinationGuard = {
  readonly coordination: {
    readonly source: ThreadId
    readonly invitation?: {
      readonly target: ThreadId
      readonly objective: ObjectiveId
      readonly request: InputId
      readonly inputId?: InputId
      readonly runId?: RunId
    }
    readonly target?: ThreadId | ReadonlyArray<ThreadId> | undefined
  }
}

type Peer = Pick<Queued, 'origin' | 'inputId'> & { readonly runId?: RunId }

export const invitationGuard = (
  target: ThreadId,
  { origin, inputId, runId }: Peer,
): CoordinationGuard | undefined =>
  origin?.invitation && {
    coordination: {
      source: origin.thread,
      target,
      invitation: {
        target,
        objective: origin.invitation,
        request: origin.request,
        inputId,
        ...(runId && { runId }),
      },
    },
  }

export const coordinationAccessSql = `
  SELECT 1 FROM threads sender WHERE sender.id = ? AND sender.coordinator IS NULL AND sender.archived_at IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM workspace_settings WHERE name = 'coordination' AND value = 'false'
    )
    AND NOT EXISTS (
      SELECT 1 FROM projects
      WHERE path = COALESCE(sender.project, sender.cwd) AND removed_at IS NOT NULL
    )
    AND NOT EXISTS (
      SELECT 1 FROM json_each(?) target WHERE NOT EXISTS (
        SELECT 1 FROM threads recipient WHERE recipient.id = target.value
          AND recipient.id <> sender.id
          AND recipient.coordinator IS NULL AND recipient.archived_at IS NULL
          AND COALESCE(recipient.project, recipient.cwd) = COALESCE(sender.project, sender.cwd)
          AND NOT EXISTS (SELECT 1 FROM thread_starts WHERE id = recipient.id)
      )
    )
`

export const coordinationBindings = ({ coordination: { source, target } }: CoordinationGuard) =>
  [source, JSON.stringify([target ?? []].flat())] as const

const denied = { query: 'SELECT 1 WHERE 0', params: [] }

const admission = (guard: CoordinationGuard, write?: Write) => {
  const { source, target, invitation } = guard.coordination

  if (!invitation || !write) {
    return { stage: 'Inspect', run: null, text: null }
  }

  if (target !== invitation.target || write.threadId !== target || invitation.runId !== undefined) {
    return
  }

  if (invitation.inputId && write.events.at(-1)?._tag === 'InputQueued') {
    return followUpStage(write.events, source, invitation)
  }

  return admissionStage(write.events, source, invitation)
}

type Invitation = NonNullable<CoordinationGuard['coordination']['invitation']>

const followUpOrigin = (last: Queued, source: ThreadId, invitation: Invitation) =>
  last.inputId === invitation.inputId &&
  last.origin?.thread === source &&
  last.origin.request === invitation.request &&
  last.origin.invitation === invitation.objective

const followUpStage = (events: Write['events'], source: ThreadId, invitation: Invitation) => {
  const last = events.at(-1)

  if (
    last?._tag !== 'InputQueued' ||
    !last.background?.length ||
    !followUpOrigin(last, source, invitation) ||
    !isFollowUp(last) ||
    !events.slice(0, -1).every((event) => event._tag === 'CommandSessionClosed')
  ) {
    return
  }

  return { stage: 'FollowUp', text: JSON.stringify(last.background), run: null }
}

const admissionStage = (
  [input, ...rest]: Write['events'],
  source: ThreadId,
  invitation: Invitation,
) => {
  if (
    !input ||
    !('inputId' in input) ||
    input.inputId !== (invitation.inputId ?? invitation.request)
  ) {
    return
  }

  if (input._tag === 'InputAccepted' && !rest.some((event) => event._tag === 'InputAccepted')) {
    return { stage: 'Accept', run: input.runId }
  }

  if (
    input._tag === 'InputQueued' &&
    rest.length === 0 &&
    queueMatches(input, source, invitation.objective)
  ) {
    return { stage: 'Queue', text: input.text }
  }
}

type Queued = Extract<ThreadEventData, { _tag: 'InputQueued' }>

const cleanReceipt = (input: Queued) =>
  input.origin?.kind === 'Request' &&
  input.delivery === 'FollowUp' &&
  !input.mayCoordinate &&
  !input.account &&
  !input.model &&
  input.mentions.length === 0 &&
  input.attachments.length === 0

const isFollowUp = (input: Queued) =>
  cleanReceipt(input) && input.continuation && input.mayNotify && input.text === ''

const queueMatches = (
  input: Extract<ThreadEventData, { _tag: 'InputQueued' }>,
  source: ThreadId,
  objective: ObjectiveId,
) =>
  cleanReceipt(input) &&
  !input.mayNotify &&
  input.origin?.thread === source &&
  input.origin.invitation === objective &&
  input.origin.request === input.inputId &&
  !input.background &&
  !input.continuation

const ownedWaits = (reports: string, input: string) => `
  NOT EXISTS (
    SELECT 1 FROM json_each(${reports}) report WHERE NOT EXISTS (
      SELECT 1 FROM background_waits w JOIN board_runs b
        ON b.thread_id = w.thread_id AND b.run_id = w.run_id AND b.revoked = 0
      JOIN thread_events parent ON parent.thread_id = w.thread_id
        AND ${savedReceipt.replaceAll('payload', 'parent.payload')}
        AND json_extract(parent.payload, '$.inputId') = b.input_id
      WHERE w.thread_id = i.thread_id AND w.id = json_extract(report.value,'$.id')
        AND w.ready = 1 AND w.input_id IS ${input} AND b.objective = i.objective
        AND json_extract(parent.payload,'$.origin.request') = i.input_id
    )
  )`

const validReceipt = `
  SELECT 1 FROM thread_events q WHERE q.thread_id = i.thread_id AND q.sequence > i.target_sequence
    AND ${savedReceipt.replaceAll('payload', 'q.payload')}
    AND json_extract(q.payload, '$.inputId') = operation.input
    AND json_extract(q.payload, '$.origin.invitation') = i.objective
    AND json_extract(q.payload, '$.origin.request') = i.input_id
    AND json_extract(q.payload, '$.origin.thread') = i.source
    AND json_extract(q.payload, '$.origin.kind') = 'Request'
    AND json_extract(q.payload, '$.delivery') = 'FollowUp'
    AND json_type(q.payload, '$.mayCoordinate') IS NULL
    AND json_type(q.payload, '$.account') IS NULL AND json_type(q.payload, '$.model') IS NULL
    AND json_array_length(q.payload,'$.attachments') = 0 AND json_array_length(q.payload,'$.mentions') = 0
    AND CASE WHEN operation.input = i.input_id THEN
      json_extract(q.payload,'$.text') = json_extract(intent.payload,'$.text')
      AND json_type(q.payload,'$.background') IS NULL AND json_type(q.payload,'$.continuation') IS NULL
      AND json_type(q.payload,'$.mayNotify') IS NULL
    ELSE
      json_extract(q.payload,'$.text') = '' AND json_extract(q.payload,'$.continuation') = 1
      AND json_extract(q.payload,'$.mayNotify') = 1 AND json_array_length(q.payload,'$.background') > 0
      AND (operation.run IS NOT NULL OR ${ownedWaits("json_extract(q.payload,'$.background')", 'operation.input')})
    END`

export const requestClosed = (source: string, sequence: string, request: string) => `EXISTS (
  SELECT 1 FROM thread_events
  WHERE thread_id = ${source} AND sequence > ${sequence} AND ${settledDelivery}
    AND json_extract(payload, '$._tag') = 'ThreadRequestClosed'
    AND json_extract(payload, '$.request') = ${request}
)`

export const invitationClosed = requestClosed('i.source', 'i.source_sequence', 'i.input_id')

const invitationAccessSql = `${coordinationAccessSql}
  AND EXISTS (
    SELECT 1 FROM board_invitations i
    JOIN team_boards b ON b.objective = i.objective
    JOIN room_members s ON s.thread_id = i.source AND s.room = b.room
    JOIN room_members t ON t.thread_id = i.thread_id AND t.room = b.room
    JOIN threads peer ON peer.id = t.thread_id AND peer.read_only = 0
    JOIN thread_events intent ON intent.thread_id = i.source AND intent.sequence = i.source_sequence
    CROSS JOIN (SELECT ? AS input, ? AS stage, ? AS text, ? AS accepting, ? AS run) operation
    WHERE i.source = sender.id AND i.thread_id = ? AND i.input_id = ? AND i.objective = ?
      AND sender.read_only = 0 AND i.retired = 0
      AND NOT EXISTS (SELECT 1 FROM thread_starts WHERE id = sender.id)
      AND json_extract(intent.payload, '$._tag') = 'ThreadRequested'
      AND json_extract(intent.payload, '$.invitation') = i.objective
      AND json_extract(intent.payload, '$.request') = i.input_id
      AND json_extract(intent.payload, '$.target') = i.thread_id
      AND NOT ${invitationClosed}
      AND NOT EXISTS (
        SELECT 1 FROM thread_events e WHERE e.thread_id = i.thread_id AND e.sequence > i.target_sequence
          AND (json_extract(e.payload, '$._tag') = 'ProviderAccountChanged'
            OR ${cancelledByUser('e.payload')}
            OR (json_extract(e.payload, '$._tag') = 'InputWithdrawn'
              AND json_extract(e.payload, '$.inputId') IN (i.input_id,operation.input)))
      )
      AND CASE operation.stage
        WHEN 'Queue' THEN operation.input = i.input_id AND json_extract(intent.payload, '$.text') = operation.text AND NOT EXISTS (
          SELECT 1 FROM thread_events q WHERE q.thread_id = i.thread_id AND q.sequence > i.target_sequence
            AND json_extract(q.payload, '$.inputId') = operation.input
        )
        WHEN 'FollowUp' THEN ${ownedWaits('operation.text', 'NULL')}
        WHEN 'Accept' THEN NOT EXISTS (
          SELECT 1 FROM thread_events a WHERE a.thread_id = i.thread_id
            AND ${savedAccepted.replaceAll('payload', 'a.payload')}
            AND json_extract(a.payload, '$.runId') = operation.accepting
        ) AND EXISTS (${validReceipt})
        ELSE (operation.input = i.input_id AND operation.run IS NULL) OR EXISTS (${validReceipt})
      END
      AND CASE WHEN operation.run IS NULL THEN NOT EXISTS (
        SELECT 1 FROM board_runs WHERE thread_id = i.thread_id AND input_id = operation.input
      ) ELSE EXISTS (
        SELECT 1 FROM board_runs WHERE thread_id = i.thread_id AND input_id = operation.input
          AND run_id = operation.run AND objective = i.objective AND revoked = 0
      ) END
  )`

export const coordinationCheck = (guard: CoordinationGuard, write?: Write) => {
  const params = coordinationBindings(guard)
  const peer = guard.coordination.invitation

  if (!peer) {
    return { query: coordinationAccessSql, params }
  }

  const attempt = admission(guard, write)

  return attempt
    ? {
        query: invitationAccessSql,
        params: [
          ...params,
          peer.inputId ?? peer.request,
          attempt.stage,
          attempt.text ?? null,
          attempt.run ?? null,
          peer.runId ?? null,
          peer.target,
          peer.request,
          peer.objective,
        ],
      }
    : denied
}
