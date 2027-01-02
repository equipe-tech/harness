import type { BoardProposal } from '@harness/contracts/board'
import type { InputId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { fitsQuestions, replyText } from '@harness/contracts/question'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Effect, HashMap, Option } from 'effect'

import { boardAuthorityHistory, boardDispatchReceipt, plainContinue } from './board-continuation.ts'
import { operationalState } from './history-lineage.ts'
import { pendingBoardWait } from './thread-coordination.ts'
import { pendingInput, submittedInput } from './thread-projections.ts'
import type { RunAdmission } from './thread-projections.ts'
import { projectPendingQuestion, projectThreadRun, teamQuestionAction } from './thread-status.ts'
import type { PendingQuestion } from './thread-status.ts'
import { isWorkerInputId } from './worker-input-id.ts'

export { boardContinuation, failedBoardNote, pauseBoardWake } from './board-continuation.ts'

type Input = ReturnType<typeof submittedInput>

export const writtenByUser = (input: Input) =>
  input?._tag === 'InputQueued' && !input.origin && !input.background && !input.continuation

const userMessage = (input: Input) =>
  input !== undefined && writtenByUser(input) && !isWorkerInputId(input.inputId)

export const queuedMessages = (events: ReadonlyArray<ThreadEvent>) => {
  const pending = pendingInput(events)

  return pending.some(userMessage)
    ? pending.filter((input) => userMessage(input) || plainContinue(input))
    : []
}

const acceptedEvents = (events: ReadonlyArray<ThreadEvent>, runId: RunId) => {
  const state = operationalState(events)

  return state
    ? Option.getOrElse(HashMap.get(state.accepted, runId), () => []).map(({ event }) => event)
    : events.flatMap((event) =>
        event._tag === 'InputAccepted' && event.runId === runId ? [event] : [],
      )
}

export const runInputs = (events: ReadonlyArray<ThreadEvent>, runId: RunId) =>
  acceptedEvents(events, runId).map(({ inputId }) => submittedInput(events, inputId))

export const invitationRun = (events: ReadonlyArray<ThreadEvent>, runId: RunId) => {
  const [first] = runInputs(events, runId)

  if (first?._tag !== 'InputQueued' || !first.origin?.invitation) {
    return
  }

  const { inputId, origin } = first

  const takeover = boardAuthorityHistory(events, runId).find(
    (event) =>
      (event._tag === 'QuestionAnswered' ||
        (event._tag === 'InputAccepted' && event.inputId !== inputId)) &&
      event.runId === runId,
  )

  return { runId, inputId, origin, takeover: takeover?.sequence }
}

const pendingPrivateInput = (events: ReadonlyArray<ThreadEvent>) =>
  pendingInput(events).some(
    (input) => input.delivery === 'Interrupt' && !input.origin && !input.background,
  )

export const continuingInvitation = (events: ReadonlyArray<ThreadEvent>, runId: RunId) => {
  const peer = invitationRun(events, runId)

  return peer && !peer.takeover && !pendingPrivateInput(events) ? peer : undefined
}

export type InvitationAccess = (
  target: ThreadId,
  peer: NonNullable<ReturnType<typeof invitationRun>>,
) => Effect.Effect<boolean>

export const makeRunAdmission =
  (allowed: InvitationAccess | undefined) =>
  (
    target: ThreadId,
    events: ReadonlyArray<ThreadEvent>,
    runId: RunId,
    admission?: RunAdmission,
  ) => {
    if (typeof admission === 'object') {
      return Effect.succeed(false)
    }

    const peer = continuingInvitation(events, runId)

    return peer ? (allowed?.(target, peer) ?? Effect.succeed(false)) : Effect.succeed(true)
  }

const grantsCoordination = (input: Input) =>
  writtenByUser(input) ||
  (input?._tag === 'InputQueued' && !input.origin?.invitation && input.mayCoordinate === true)

const followsRequest = (input: Input) =>
  input?._tag === 'InputQueued' && (input.origin?.kind === 'Request' || input.mayNotify === true)

export type CoordinationScope = 'Full' | 'Notices'

export const coordinationScope = (
  events: ReadonlyArray<ThreadEvent>,
  runId: RunId | undefined,
): CoordinationScope | undefined => {
  const inputs = (runId === undefined ? [] : runInputs(events, runId)).filter(
    (input, index) => index === 0 || !plainContinue(input),
  )

  if (inputs.length === 0) {
    return undefined
  }

  if (inputs.every(grantsCoordination)) {
    return 'Full'
  }

  return inputs.every((input) => grantsCoordination(input) || followsRequest(input))
    ? 'Notices'
    : undefined
}

export const runMayCoordinate = (events: ReadonlyArray<ThreadEvent>, runId: RunId | undefined) =>
  coordinationScope(events, runId) === 'Full'

const grantsBoard = (input: Input) =>
  userMessage(input) ||
  (input?._tag === 'InputQueued' &&
    input.origin?.kind !== 'Request' &&
    (input.mayCoordinate === true || input.mayUseBoard === true))

export const savedAuthority = (
  events: ReadonlyArray<ThreadEvent>,
  runIds: ReadonlyArray<RunId | undefined>,
): Pick<
  Extract<ThreadEvent, { _tag: 'InputQueued' }>,
  'mayCoordinate' | 'mayNotify' | 'mayUseBoard'
> => {
  const scopes = new Set(runIds.map((runId) => coordinationScope(events, runId)))

  if (scopes.size !== 1) {
    return {}
  }

  if (scopes.has('Full')) {
    return { mayCoordinate: true }
  }

  if (!scopes.has('Notices')) {
    return {}
  }

  const mayUseBoard = runIds.every((runId) => runId && runInputs(events, runId).some(grantsBoard))

  return { mayNotify: true, ...(mayUseBoard && { mayUseBoard }) }
}

export const startedByUser = (events: ReadonlyArray<ThreadEvent>, runId: RunId) =>
  writtenByUser(runInputs(events, runId)[0])

export const unattendedRequests = (events: ReadonlyArray<ThreadEvent>) => {
  const last = events.findLastIndex(
    (event) =>
      event._tag === 'QuestionAnswered' ||
      (event._tag === 'InputAccepted' && writtenByUser(submittedInput(events, event.inputId))),
  )

  return events
    .slice(last + 1)
    .filter((event) => event._tag === 'ThreadRequested' && !startedByUser(events, event.runId))
    .length
}

export const useTeamGroup = 'Use this group'
export const startTeamPeers = 'Start these peers'
export const resumeMembers = 'Resume'
export const recoverAttempt = 'Reopen this task'
export const changeCriteria = 'Change the criteria'
export const endGuarantee = 'End the guarantee'

const approvalLabel = (proposal: BoardProposal) => {
  switch (proposal._tag) {
    case 'Open':
      return useTeamGroup
    case 'Peers':
      return startTeamPeers
    case 'Resume':
      return resumeMembers
    case 'Recover':
      return recoverAttempt
    case 'Criteria':
      return proposal.criteria === null ? endGuarantee : changeCriteria
  }
}

type Answer = Extract<ThreadEvent, { _tag: 'QuestionAnswered' }>

type TeamDecision = {
  readonly proposal: BoardProposal
  readonly inputId: InputId
  readonly action: 'Approved' | 'Declined' | 'Revise'
}

const matchesQuestion = (
  { runId, toolCallId, questions }: PendingQuestion,
  { runId: answering, toolCallId: answered, reply, text }: Answer,
) =>
  runId === answering &&
  toolCallId === answered &&
  reply !== undefined &&
  teamQuestionAction(questions, true) === 'Confirm' &&
  questions[0]?.field === 'SingleChoice' &&
  fitsQuestions(questions, reply) &&
  replyText(questions, reply) === text

const decisionAction = (reply: Answer['reply'], label: string): TeamDecision['action'] => {
  const [selected] = reply?._tag === 'Answered' ? reply.answers : []

  if (selected?.choices[0] === label) {
    return 'Approved'
  }

  return selected?.text === undefined ? 'Declined' : 'Revise'
}

const teamDecision = (
  question: PendingQuestion | undefined,
  answer: Answer,
): ReadonlyArray<TeamDecision> => {
  const proposal = question?.team
  const label = proposal && approvalLabel(proposal)

  return proposal &&
    label &&
    label === question.questions[0]?.options[0]?.label &&
    matchesQuestion(question, answer)
    ? [{ proposal, inputId: answer.inputId, action: decisionAction(answer.reply, label) }]
    : []
}

const acceptsMessage = (events: ReadonlyArray<ThreadEvent>, event: ThreadEvent) =>
  event._tag === 'InputAccepted' && userMessage(submittedInput(events, event.inputId))

const teamDecisions = (events: ReadonlyArray<ThreadEvent>, runId: RunId) => {
  const asked = new Map<number, PendingQuestion>()
  let decided: Array<TeamDecision & { readonly runId: RunId }> = []

  for (const event of events) {
    if (event._tag === 'QuestionAsked' && event.team) {
      asked.set(event.sequence, event)
    } else if (event._tag === 'QuestionAnswered') {
      const decisions = teamDecision(asked.get(event.teamQuestionSequence ?? 0), event)

      decided.push(...decisions.map((decision) => ({ ...decision, runId: event.runId })))
    } else if (decided.length && acceptsMessage(events, event)) {
      decided = decided.filter(({ action }) => action === 'Approved')
    }
  }

  return decided.flatMap(({ runId: run, ...decision }) =>
    run === runId || decision.action !== 'Approved' ? [decision] : [],
  )
}

export const refusedProposal = (
  decisions: ReadonlyArray<TeamDecision>,
  tag: BoardProposal['_tag'],
) => latestDecision(decisions, tag)?.action === 'Declined'

export const latestDecision = <Tag extends BoardProposal['_tag']>(
  decisions: ReadonlyArray<TeamDecision>,
  tag: Tag,
) =>
  decisions.findLast(
    (decision): decision is TeamDecision & { proposal: Extract<BoardProposal, { _tag: Tag }> } =>
      decision.proposal._tag === tag,
  )

export const answersMessage = (events: ReadonlyArray<ThreadEvent>, runId: RunId) => {
  const step = events.findLast(
    (event) =>
      (event._tag === 'InputAccepted' ||
        event._tag === 'ResponseEnded' ||
        event._tag === 'QuestionAsked') &&
      event.runId === runId,
  )

  return step !== undefined && acceptsMessage(events, step)
}

const sentByUser = (events: ReadonlyArray<ThreadEvent>, event: ThreadEvent) => {
  if (event._tag !== 'InputAccepted') {
    return event._tag === 'QuestionAnswered'
  }

  const input = submittedInput(events, event.inputId)

  return (
    userMessage(input) ||
    (input?._tag === 'InputQueued' && plainContinue(input) && input.origin === undefined)
  )
}

export const answersUser = (events: ReadonlyArray<ThreadEvent>, runId: RunId) => {
  const answered = events.findLastIndex(
    (event) =>
      (event._tag === 'ResponseEnded' || event._tag === 'RunPaused') && event.runId === runId,
  )

  return events
    .slice(answered + 1)
    .some((event) => 'runId' in event && event.runId === runId && sentByUser(events, event))
}

export const parkedWithoutMessage = (
  events: ReadonlyArray<ThreadEvent>,
  runId: RunId,
  toolCallId: ToolCallId,
) =>
  projectThreadRun(events).runId === runId &&
  (pendingBoardWait(events)?.toolCallId === toolCallId ||
    boardDispatchReceipt(events, runId)?.call.toolCallId === toolCallId) &&
  !queuedMessages(events).length &&
  !answersMessage(events, runId)

type Origin =
  | { readonly kind: 'User'; readonly source: null }
  | { readonly kind: 'Invitation'; readonly source: ThreadId }

export type PlanningOrigin = Origin & {
  readonly inputId: InputId
  readonly messagedAt?: number
  readonly mayCoordinate: boolean
  readonly decisions: ReadonlyArray<TeamDecision>
}

const boardOrigin = (
  events: ReadonlyArray<ThreadEvent>,
  threadId: ThreadId,
  runId: RunId,
): Origin | undefined => {
  if (runInputs(events, runId).some(grantsBoard)) {
    return { kind: 'User', source: null }
  }

  const origin = invitationRun(events, runId)?.origin

  if (origin?.kind === 'Request' && origin.thread !== threadId) {
    return { kind: 'Invitation', source: origin.thread }
  }
}

export const planningOrigin = (
  events: ReadonlyArray<ThreadEvent>,
  threadId: ThreadId,
  runId: RunId,
): PlanningOrigin | undefined => {
  if (projectThreadRun(events).runId !== runId || projectPendingQuestion(events, runId)) {
    return
  }

  const [first] = acceptedEvents(events, runId)
  const origin = boardOrigin(events, threadId, runId)

  if (!first || !origin) {
    return
  }

  const message = runInputs(events, runId).findLast(userMessage)

  return {
    ...origin,
    inputId: first.inputId,
    ...(message && { messagedAt: message.recordedAt ?? 0 }),
    mayCoordinate: runMayCoordinate(events, runId),
    decisions: teamDecisions(events, runId),
  }
}
