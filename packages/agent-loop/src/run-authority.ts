import type { BoardProposal } from '@harness/contracts/board'
import type { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import { fitsQuestions, replyText } from '@harness/contracts/question'
import type { Question } from '@harness/contracts/question'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Effect, HashMap, Option } from 'effect'

import { operationalState } from './history-lineage.ts'
import { pendingInput, submittedInput } from './thread-projections.ts'
import type { PendingInput, RunAdmission } from './thread-projections.ts'
import { projectPendingQuestion, projectThreadRun, teamQuestionAction } from './thread-status.ts'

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

type Answer = Extract<ThreadEvent, { _tag: 'QuestionAnswered' }>

const approvedReply = (questions: ReadonlyArray<Question>, { reply, text }: Answer) => {
  if (reply?._tag !== 'Answered' || reply.answers.length !== 1) {
    return false
  }

  const [answer] = reply.answers

  return (
    answer?.choices.length === 1 &&
    answer.choices[0] === useTeamGroup &&
    answer.text === undefined &&
    fitsQuestions(questions, reply) &&
    replyText(questions, reply) === text
  )
}

const proposalFor = (events: ReadonlyArray<ThreadEvent>, answer: Answer) => {
  const question = events.findLast(
    (event) => event._tag === 'QuestionAsked' && event.runId === answer.runId,
  )

  if (
    question?._tag === 'QuestionAsked' &&
    question.sequence === answer.teamQuestionSequence &&
    question.sequence < answer.sequence &&
    question.toolCallId === answer.toolCallId &&
    teamQuestionAction(question.questions, true) === 'Confirm' &&
    approvedReply(question.questions, answer)
  ) {
    return question.team
  }
}

const confirmedTeam = (events: ReadonlyArray<ThreadEvent>, runId: RunId, inputId: InputId) => {
  const answer = events.findLast(
    (event): event is Answer => event._tag === 'QuestionAnswered' && event.runId === runId,
  )

  if (!answer) {
    return
  }

  const proposal = proposalFor(events, answer)

  return proposal?.inputId === inputId ? { proposal, answer } : undefined
}

type Origin =
  | { readonly kind: 'User'; readonly source: null }
  | { readonly kind: 'Invitation'; readonly source: ThreadId }

export type PlanningOrigin = Origin & {
  readonly inputId: InputId
  readonly approval?: BoardProposal
}

const indirectPrefixes = ['room:', 'task:', 'message:']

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
    indirectPrefixes.some((prefix) => input.inputId.startsWith(prefix))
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

const stopsPlanning = (
  event: ThreadEvent,
  runId: RunId,
  origin: Origin,
  consent: Answer | undefined,
) =>
  (event._tag === 'RunCancelled' ||
    event._tag === 'RunEnded' ||
    (event._tag === 'RunPaused' && (origin.kind !== 'User' || event.pendingEnd !== undefined)) ||
    (event._tag === 'QuestionAnswered' && event !== consent)) &&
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
  const consent = origin.kind === 'User' ? confirmedTeam(events, runId, inputId) : undefined

  const interrupted = events.some(
    (event) =>
      stopsPlanning(event, runId, origin, consent?.answer) ||
      (event.sequence > sequence &&
        (event._tag === 'InputAccepted' || (event._tag === 'InputQueued' && !event.origin))),
  )

  if (!interrupted && (!consent || consent.proposal.audience.members.includes(threadId))) {
    return { ...origin, inputId, ...(consent && { approval: consent.proposal }) }
  }
}
