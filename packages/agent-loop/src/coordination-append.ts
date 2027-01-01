import type { BoardProposal, ObjectiveId } from '@harness/contracts/board'
import type { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'

import { savedAccepted, savedReceipt } from './thread-event-filters.ts'

type Write = { readonly threadId: ThreadId; readonly events: ReadonlyArray<ThreadEventData> }

export type CoordinationGuard = {
  readonly coordination: {
    readonly source: ThreadId
    readonly peerProposal?: BoardProposal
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

const recoveryTarget = `
      AND json_type(q.payload, '$.team.expansion') IS NULL
      AND json_extract(q.payload, '$.team.recovery.objective') = o.id
      AND json_extract(q.payload, '$.team.recovery.revision') = o.revision
      AND EXISTS (
        SELECT 1 FROM board_tasks t
        WHERE t.objective = o.id AND t.id = json_extract(q.payload, '$.team.recovery.task')
          AND t.owner = json_extract(q.payload, '$.team.recovery.member')
          AND json_extract(t.body, '$.state._tag') = 'Suspended'
          AND json_extract(t.body, '$.state.member') = t.owner
          AND json_extract(t.body, '$.state.run') = json_extract(q.payload, '$.team.recovery.run')
          AND json_extract(t.body, '$.state.attempt') = json_extract(q.payload, '$.team.recovery.attempt')
          AND json_extract(t.body, '$.title') = json_extract(q.payload, '$.team.recovery.title')
          AND json_extract(t.body, '$.expected') = json_extract(q.payload, '$.team.recovery.expected')
      )`

const expansionTarget = `
      AND json_type(q.payload, '$.team.recovery') IS NULL
      AND json_extract(q.payload, '$.team.expansion.objective') = o.id
      AND json_extract(q.payload, '$.team.expansion.command.revision') = o.revision`

const peerProposalSql = (target: string) => `${coordinationAccessSql}
  AND sender.read_only = 0 AND EXISTS (
    SELECT 1 FROM board_runs run
    JOIN board_objectives o ON o.id = run.objective AND o.origin = run.thread_id AND o.input_id = run.input_id
    JOIN team_boards b ON b.room = o.room
    JOIN rooms r ON r.id = b.room AND r.project = b.project AND r.group_id = b.group_id
    JOIN room_members m ON m.room = r.id AND m.thread_id = run.thread_id
    JOIN thread_events q ON q.thread_id = run.thread_id
    WHERE run.thread_id = sender.id AND run.run_id = ? AND run.input_id = ? AND run.revoked = 0
      AND q.sequence = ? AND json_extract(q.payload, '$._tag') = 'QuestionAsked'
      AND json_extract(q.payload, '$.runId') = run.run_id AND json_extract(q.payload, '$.toolCallId') = ?
      AND json_extract(q.payload, '$.team.inputId') = run.input_id
      AND o.id = ? AND o.revision = ? AND o.paused = 0
      ${target}
      AND json_extract(q.payload, '$.team.goal') = o.goal AND json_extract(q.payload, '$.team.criteria') = o.criteria
      AND r.id = ? AND r.project = ? AND r.group_id = ? AND b.revision = ?
      AND json_extract(q.payload, '$.team.audience.room') = r.id
      AND json_extract(q.payload, '$.team.audience.project') = r.project
      AND json_extract(q.payload, '$.team.audience.group') = r.group_id
      AND json_extract(q.payload, '$.team.audience.revision') = b.revision
      AND json_extract(q.payload, '$.team.audience.sequence') = ?
      AND json_extract(q.payload, '$.team.audience.members') = ?
      AND json_extract(q.payload, '$.team.audience.sequence') = (
        SELECT COALESCE(MAX(sequence), 0) FROM room_posts WHERE room = r.id
      )
      AND json_extract(q.payload, '$.team.audience.members') = (
        SELECT json_group_array(thread_id) FROM (
          SELECT member.thread_id, s.id AS starting FROM room_members member
          LEFT JOIN thread_starts s ON s.id = member.thread_id
          WHERE member.room = r.id ORDER BY member.thread_id
        ) HAVING COUNT(starting) = 0
      )
      AND NOT EXISTS (
        SELECT 1 FROM thread_events e WHERE e.thread_id = sender.id AND e.sequence > q.sequence
          AND json_extract(e.payload, '$._tag') IN (
            'QuestionAsked', 'QuestionAnswered', 'InputAccepted', 'RunCancelled', 'RunEnded'
          )
      )
  )`

const peerApproval = ([answer, finish]: Write['events']) => {
  if (
    answer?._tag === 'QuestionAnswered' &&
    answer.reply?._tag === 'Answered' &&
    finish?._tag === 'ToolCallFinished' &&
    finish.runId === answer.runId &&
    finish.toolCallId === answer.toolCallId &&
    finish.outcome._tag === 'Completed'
  ) {
    return answer
  }
}

const proposalTarget = ({ recovery, expansion }: BoardProposal) => {
  if (expansion && !recovery) {
    return {
      objective: expansion.objective,
      revision: expansion.command.revision,
      sql: expansionTarget,
    }
  }

  if (recovery && !expansion) {
    return { objective: recovery.objective, revision: recovery.revision, sql: recoveryTarget }
  }
}

const peerProposalCheck = (guard: CoordinationGuard, write?: Write) => {
  const { source, peerProposal, invitation, target } = guard.coordination

  const answer =
    write?.threadId === source && write.events.length === 2 && peerApproval(write.events)

  if (!answer || !answer.teamQuestionSequence || !peerProposal || invitation || target) {
    return denied
  }

  const { inputId, audience } = peerProposal
  const subject = proposalTarget(peerProposal)

  if (!subject) {
    return denied
  }

  return {
    query: peerProposalSql(subject.sql),
    params: [
      ...coordinationBindings(guard),
      answer.runId,
      inputId,
      answer.teamQuestionSequence,
      answer.toolCallId,
      subject.objective,
      subject.revision,
      audience.room,
      audience.project,
      audience.group,
      audience.revision,
      audience.sequence,
      JSON.stringify(audience.members),
    ],
  }
}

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
  SELECT 1 FROM thread_events q WHERE q.thread_id = i.thread_id AND q.sequence > d.target_sequence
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

const invitationAccessSql = `${coordinationAccessSql}
  AND EXISTS (
    SELECT 1 FROM board_dispatches d
    JOIN board_invitations i USING(input_id)
    JOIN board_objectives o ON o.id = i.objective
    JOIN room_members s ON s.thread_id = i.source AND s.room = o.room
    JOIN room_members t ON t.thread_id = i.thread_id AND t.room = o.room
    JOIN threads peer ON peer.id = t.thread_id AND peer.read_only = 0
    JOIN thread_events intent ON intent.thread_id = i.source AND intent.sequence = d.source_sequence
    CROSS JOIN (SELECT ? AS input, ? AS stage, ? AS text, ? AS accepting, ? AS run) operation
    WHERE i.source = sender.id AND i.thread_id = ? AND i.input_id = ? AND i.objective = ?
      AND sender.read_only = 0 AND i.retired = 0 AND o.paused = 0 AND o.origin = sender.id
      AND NOT EXISTS (SELECT 1 FROM thread_starts WHERE id = sender.id)
      AND json_extract(intent.payload, '$._tag') = 'ThreadRequested'
      AND json_extract(intent.payload, '$.invitation') = i.objective
      AND json_extract(intent.payload, '$.request') = i.input_id
      AND json_extract(intent.payload, '$.target') = i.thread_id
      AND NOT EXISTS (
        SELECT 1 FROM thread_events e WHERE e.thread_id = i.source AND e.sequence > d.source_sequence
          AND (json_extract(e.payload, '$._tag') = 'ProviderAccountChanged'
          OR (json_extract(e.payload, '$._tag') = 'ThreadRequestClosed'
            AND json_extract(e.payload, '$.request') = i.input_id)
          OR (json_extract(e.payload, '$._tag') = 'RunCancelled'
            AND json_extract(e.payload, '$.runId') = json_extract(intent.payload, '$.runId')))
      )
      AND NOT EXISTS (
        SELECT 1 FROM thread_events e WHERE e.thread_id = i.thread_id AND e.sequence > d.target_sequence
          AND (json_extract(e.payload, '$._tag') = 'ProviderAccountChanged'
            OR (json_extract(e.payload, '$._tag') = 'RunCancelled' AND json_type(e.payload, '$.source') IS NULL)
            OR (json_extract(e.payload, '$._tag') = 'InputWithdrawn'
              AND json_extract(e.payload, '$.inputId') IN (i.input_id,operation.input)))
      )
      AND CASE operation.stage
        WHEN 'Queue' THEN operation.input = i.input_id AND json_extract(intent.payload, '$.text') = operation.text AND NOT EXISTS (
          SELECT 1 FROM thread_events q WHERE q.thread_id = i.thread_id AND q.sequence > d.target_sequence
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
  if (guard.coordination.peerProposal !== undefined) {
    return peerProposalCheck(guard, write)
  }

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
