import type { BoardAudience, BoardProposal, BoardExpansion } from '@harness/contracts/board'
import type { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import { fitsQuestions, replyText } from '@harness/contracts/question'
import type { QuestionReply } from '@harness/contracts/question'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Effect, Equal, HashMap, Option, Struct } from 'effect'

import { operationalState } from './history-lineage.ts'
import { pendingInput, submittedInput } from './thread-projections.ts'
import type { PendingInput, RunAdmission } from './thread-projections.ts'
import { projectPendingQuestion, projectThreadRun, teamQuestionAction } from './thread-status.ts'
import type { PendingQuestion } from './thread-status.ts'

type Input = ReturnType<typeof submittedInput>

export const writtenByUser = (input: Input) =>
  input?._tag === 'InputQueued' && !input.origin && !input.background && !input.continuation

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

  const takeover = events.find(
    (event) =>
      (event._tag === 'QuestionAnswered' ||
        (event._tag === 'InputAccepted' && event.inputId !== inputId)) &&
      event.runId === runId,
  )

  return { runId, inputId, origin, takeover: takeover?.sequence }
}

export const pendingPrivateInput = (events: ReadonlyArray<ThreadEvent>) =>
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

const plainContinue = (input: Input) =>
  input?._tag === 'InputQueued' && input.continuation === true && !input.background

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

export const savedAuthority = (
  events: ReadonlyArray<ThreadEvent>,
  runIds: ReadonlyArray<RunId | undefined>,
): Pick<Extract<ThreadEvent, { _tag: 'InputQueued' }>, 'mayCoordinate' | 'mayNotify'> => {
  const scopes = new Set(runIds.map((runId) => coordinationScope(events, runId)))

  if (scopes.size !== 1) {
    return {}
  }

  if (scopes.has('Full')) {
    return { mayCoordinate: true }
  }

  return scopes.has('Notices') ? { mayNotify: true } : {}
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
export const recoverAttempt = 'Reopen this task'
export const keepSuspended = 'Keep it suspended'

type Answer = Extract<ThreadEvent, { _tag: 'QuestionAnswered' }>

type Accepted = Extract<ThreadEvent, { _tag: 'InputAccepted' }>

const selected = (reply: QuestionReply, label: string) =>
  reply._tag === 'Answered' && reply.answers[0]?.choices[0] === label

export const approvesPeers = (reply: QuestionReply) => selected(reply, startTeamPeers)

export const approvesRecovery = (reply: QuestionReply) => selected(reply, recoverAttempt)

const unapprovedChoice = (reply: QuestionReply): PeerDecision['action'] =>
  reply._tag === 'Answered' && reply.answers[0]?.text !== undefined ? 'Revise' : 'Declined'

type PeerDecision = {
  readonly action: 'Declined' | 'Revise'
  readonly proposal: BoardProposal
}

type Decisions = {
  readonly approval?: BoardProposal
  readonly formation?: BoardProposal
  readonly peerDecision?: PeerDecision
  readonly recoveries?: ReadonlyArray<{
    readonly proposal: BoardProposal
    readonly inputId: InputId
    readonly action: 'Approved' | PeerDecision['action']
  }>
}

const matchesQuestion = (
  question: PendingQuestion,
  answer: Answer,
  threadId: ThreadId,
  first: Accepted,
) =>
  question.team?.inputId === first.inputId &&
  question.team.audience.members.includes(threadId) &&
  question.sequence > first.sequence &&
  question.sequence === answer.teamQuestionSequence &&
  question.sequence < answer.sequence &&
  question.toolCallId === answer.toolCallId &&
  teamQuestionAction(question.questions, true) === 'Confirm' &&
  question.questions[0]?.field === 'SingleChoice'

const samePlan = (previous: BoardProposal, next: BoardProposal) =>
  previous.goal === next.goal &&
  previous.criteria === next.criteria &&
  previous.audience.project === next.audience.project &&
  previous.audience.group === next.audience.group &&
  previous.audience.room === next.audience.room

const instructions = ({ title, create, repository }: BoardExpansion['placements'][number]) => ({
  title,
  create: Struct.omit(create, ['inputId']),
  repository,
})

const samePeers = (previous: BoardExpansion, next: BoardExpansion) => {
  const remaining = previous.placements.map(instructions)

  for (const peer of next.placements) {
    const placement = instructions(peer)
    const index = remaining.findIndex((item) => Equal.equals(item, placement))

    if (index === -1) {
      return false
    }

    remaining.splice(index, 1)
  }

  return remaining.length === 0
}

export const revisesPeers = (
  { action, proposal }: PeerDecision,
  expansion: BoardExpansion,
  audience: BoardAudience,
) =>
  action === 'Revise' &&
  proposal.expansion?.objective === expansion.objective &&
  !(Equal.equals(proposal.audience, audience) && samePeers(proposal.expansion, expansion))

const validExpansion = (prior: Decisions, next: BoardProposal) => {
  const { approval, peerDecision } = prior

  if (approval?.expansion || (approval && !samePlan(approval, next))) {
    return false
  }

  if (!peerDecision) {
    return true
  }

  const { expansion } = next

  return (
    expansion !== undefined &&
    samePlan(peerDecision.proposal, next) &&
    revisesPeers(peerDecision, expansion, next.audience)
  )
}

const peerDecision = (
  prior: Decisions,
  proposal: BoardProposal,
  reply: QuestionReply,
): Decisions | false => {
  const { approval } = prior

  if (!validExpansion(prior, proposal)) {
    return false
  }

  if (approvesPeers(reply)) {
    return {
      approval: proposal,
      ...(approval && { formation: approval }),
      ...(prior.recoveries && { recoveries: prior.recoveries }),
    }
  }

  return { ...prior, peerDecision: { action: unapprovedChoice(reply), proposal } }
}

const peerOptions = ({ questions }: PendingQuestion) =>
  Equal.equals(
    questions[0]?.options.map((option) => option.label),
    [startTeamPeers, 'Do not start them'],
  )

const recoveryDecision = (
  prior: Decisions,
  { questions }: PendingQuestion,
  proposal: BoardProposal,
  inputId: InputId,
  reply: QuestionReply,
): Decisions | false => {
  const options = questions[0]?.options.map((option) => option.label)

  if (proposal.expansion || !Equal.equals(options, [recoverAttempt, keepSuspended])) {
    return false
  }

  const action = approvesRecovery(reply) ? 'Approved' : unapprovedChoice(reply)

  return { ...prior, recoveries: [...(prior.recoveries ?? []), { proposal, inputId, action }] }
}

const confirmsFormation = (prior: Decisions, reply: QuestionReply) =>
  !prior.approval && !prior.peerDecision && selected(reply, useTeamGroup)

const decisionFor = (
  prior: Decisions,
  question: PendingQuestion,
  answer: Answer,
): Decisions | false => {
  const { team, questions } = question
  const { reply, text } = answer

  if (!team || !reply || !fitsQuestions(questions, reply) || replyText(questions, reply) !== text) {
    return false
  }

  if (team.recovery) {
    return recoveryDecision(prior, question, team, answer.inputId, reply)
  }

  if (team.expansion) {
    return peerOptions(question) ? peerDecision(prior, team, reply) : false
  }

  return confirmsFormation(prior, reply) ? { approval: team } : false
}

const confirmedTeam = (events: ReadonlyArray<ThreadEvent>, threadId: ThreadId, first: Accepted) => {
  let pending: PendingQuestion | undefined
  let decisions: Decisions = {}

  for (const event of events) {
    if (!('runId' in event) || event.runId !== first.runId) {
      continue
    }

    if (event._tag === 'QuestionAsked') {
      if (pending) {
        return false
      }

      pending = event
    } else if (event._tag === 'QuestionAnswered') {
      if (!pending || !matchesQuestion(pending, event, threadId, first)) {
        return false
      }

      const next = decisionFor(decisions, pending, event)

      if (!next) {
        return false
      }

      decisions = next

      pending = undefined
    }
  }

  return decisions
}

type Origin =
  | { readonly kind: 'User'; readonly source: null }
  | { readonly kind: 'Invitation'; readonly source: ThreadId }

export type PlanningOrigin = Origin & Decisions & { readonly inputId: InputId }

const indirectPrefixes = ['room:', 'task:', 'message:']

const indirectInput = (input: PendingInput) =>
  indirectPrefixes.some((prefix) => input.inputId.startsWith(prefix))

export const privateUserInput = (input: PendingInput) =>
  writtenByUser(input) && !indirectInput(input)

const invitedContinuation = (input: PendingInput) =>
  input.origin?.invitation !== undefined &&
  input.continuation &&
  input.background?.length &&
  input.mayNotify

const planningInput = (events: ReadonlyArray<ThreadEvent>, runId: RunId) => {
  const accepted = acceptedEvents(events, runId)
  const [first] = accepted

  if (!first || accepted.length !== 1) {
    return
  }

  const receipt = events.filter((event) => 'inputId' in event && event.inputId === first.inputId)
  const [input] = receipt

  if (
    receipt.length !== 2 ||
    input?._tag !== 'InputQueued' ||
    ((input.continuation || input.background) && !invitedContinuation(input)) ||
    indirectInput(input)
  ) {
    return
  }

  return { input, first }
}

const executionOrigin = (
  threadId: ThreadId,
  input: PendingInput,
  scope: CoordinationScope | undefined,
): Origin | undefined => {
  if (scope === 'Full' && writtenByUser(input)) {
    return { kind: 'User', source: null }
  }

  const { origin } = input

  if (
    scope === 'Notices' &&
    input.delivery === 'FollowUp' &&
    origin?.kind === 'Request' &&
    (origin.request === input.inputId || invitedContinuation(input)) &&
    origin.thread !== threadId
  ) {
    return { kind: 'Invitation', source: origin.thread }
  }
}

const stopsPlanning = (event: ThreadEvent, runId: RunId, origin: Origin) =>
  (event._tag === 'RunCancelled' ||
    event._tag === 'RunEnded' ||
    (event._tag === 'RunPaused' && (origin.kind !== 'User' || event.pendingEnd !== undefined)) ||
    (event._tag === 'QuestionAnswered' && origin.kind !== 'User')) &&
  event.runId === runId

export const planningOrigin = (
  events: ReadonlyArray<ThreadEvent>,
  threadId: ThreadId,
  runId: RunId,
): PlanningOrigin | undefined => {
  if (projectThreadRun(events).runId !== runId || projectPendingQuestion(events, runId)) {
    return
  }

  const admitted = planningInput(events, runId)

  if (!admitted) {
    return
  }

  const origin = executionOrigin(threadId, admitted.input, coordinationScope(events, runId))

  if (!origin) {
    return
  }

  const { inputId, sequence } = admitted.first

  const approval = origin.kind === 'User' ? confirmedTeam(events, threadId, admitted.first) : {}

  const interrupted = events.some(
    (event) =>
      stopsPlanning(event, runId, origin) ||
      (event.sequence > sequence &&
        (event._tag === 'InputAccepted' || (event._tag === 'InputQueued' && !event.origin))),
  )

  if (!interrupted && approval !== false) {
    return { ...origin, inputId, ...approval }
  }
}
