import { InputId } from '@harness/contracts/ids'
import type { RunId } from '@harness/contracts/ids'
import { ThreadEventData } from '@harness/contracts/thread-event'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { ToolOutcome } from '@harness/contracts/turn-item'
import { Option, Schema } from 'effect'

import { acceptedBoardContinuation } from './board-continuation.ts'
import { callKey } from './cell-collection.ts'
import { clipExcerpt } from './event-text.ts'
import { lastAssistantText } from './task-delegation.ts'
import {
  decodeThreadWait,
  invitationPrefix,
  isInvitationWait,
  waitThreadName,
} from './thread-coordination.ts'
import { isInvitationInput, submittedInput } from './thread-projections.ts'

export type ThreadRequest = Extract<ThreadEvent, { _tag: 'ThreadRequested' }>

export type RequestOutcome = Extract<ThreadEventData, { _tag: 'ThreadRequestClosed' }>

export const isInvitation = ({
  request,
  invitation,
}: Pick<ThreadRequest, 'request' | 'invitation'>) =>
  invitation !== undefined || request.startsWith(invitationPrefix)

const followsInvitation = (request: InputId, input: ReturnType<typeof submittedInput>) =>
  request.startsWith(invitationPrefix) ||
  (input?._tag === 'InputQueued' && isInvitationInput(input))

const answerLimit = 8000

const finalAnswer = (events: ReadonlyArray<ThreadEvent>, runId: RunId) => {
  const response = events.findLast((event) => 'responseId' in event && event.runId === runId)

  if (!response || !('responseId' in response)) {
    return undefined
  }

  const final = events.filter(
    (event) =>
      event._tag === 'ItemCompleted' &&
      event.runId === runId &&
      event.responseId === response.responseId,
  )

  const text = lastAssistantText(final, runId)

  return text && clipExcerpt(text, answerLimit)
}

const stopStatus = (event: ThreadEvent): RequestOutcome['status'] | undefined => {
  switch (event._tag) {
    case 'InputAccepted':
    case 'QuestionAnswered':
      return 'taken_over'
    case 'RunCancelled':
      return 'cancelled'
    case 'RunPaused':
      return 'paused'
    case 'ProviderAccountChanged':
      return 'failed'
    case 'RunEnded':
      return event.failure ? 'failed' : 'completed'
    default:
      return undefined
  }
}

type RunningRequest = {
  readonly _tag: 'Running'
  readonly inputId: InputId
  readonly runId: RunId
  readonly asking: boolean
  readonly shared: boolean
}

export type HeldRequest = {
  readonly _tag: 'Held'
  readonly runId: RunId
  readonly waits: ReadonlyArray<number>
  readonly shared: boolean
  readonly statusOnly?: true
}

type RequestState = RequestOutcome | { readonly _tag: 'Queued' } | RunningRequest | HeldRequest

type Accepted = Extract<ThreadEvent, { _tag: 'InputAccepted' }>

const running = ({ inputId, runId }: Accepted, shared: boolean): RunningRequest => ({
  _tag: 'Running',
  inputId,
  runId,
  asking: false,
  shared,
})

const ownWaits = (event: ThreadEvent, runs: ReadonlySet<RunId>) =>
  event._tag === 'RunEnded'
    ? (event.waits ?? []).flatMap(({ id, runId }) => (runs.has(runId) ? [id] : []))
    : []

const requestStop = (
  events: ReadonlyArray<ThreadEvent>,
  index: number,
  request: InputId,
  event: ThreadEvent,
  statusOnly: boolean,
) => {
  if (
    statusOnly &&
    event._tag === 'InputAccepted' &&
    acceptedBoardContinuation(events, index, event)
  ) {
    const input = submittedInput(events, request)

    if (
      input?._tag === 'InputQueued' &&
      input.origin?.request === request &&
      input.origin.invitation
    ) {
      return
    }
  }

  return stopStatus(event)
}

const followRun = (
  state: RunningRequest,
  { request, statusOnly }: { readonly request: InputId; readonly statusOnly: boolean },
  events: ReadonlyArray<ThreadEvent>,
  index: number,
  event: ThreadEvent,
  runs: ReadonlySet<RunId>,
): RequestState => {
  const { runId } = state

  if (!('runId' in event) || event.runId !== runId) {
    return state
  }

  if (event._tag === 'QuestionAsked') {
    return { ...state, asking: true }
  }

  const status = requestStop(events, index, request, event, statusOnly)

  if (!status) {
    return state
  }

  const closed = { _tag: 'ThreadRequestClosed', request, targetRun: runId, status } as const

  if (status !== 'completed') {
    return closed
  }

  const waits = ownWaits(event, runs)

  if (waits.length > 0) {
    return { _tag: 'Held', runId, waits, shared: state.shared, ...(statusOnly && { statusOnly }) }
  }

  if (statusOnly) {
    return closed
  }

  const answer = finalAnswer(events.slice(0, index), runId)

  return answer ? { ...closed, answer } : closed
}

const remainingWaits = (
  state: HeldRequest,
  request: InputId,
  event: Extract<ThreadEvent, { _tag: 'RunEnded' }>,
  runs: ReadonlySet<RunId>,
): RequestState => {
  const waits = state.waits.filter(
    (id) => !event.waits?.some((wait) => wait.id === id && !runs.has(wait.runId)),
  )

  return waits.length > 0 ? { ...state, waits } : lostWait(request, state)
}

const invitationWaits = (events: ReadonlyArray<ThreadEvent>, until: Accepted) => {
  const invited = new Set<RunId>()
  const held = new Set<number>()
  const inputs = new Map<InputId, Extract<ThreadEvent, { _tag: 'InputQueued' }>>()

  for (const event of events) {
    if (event === until) {
      break
    }

    if (event._tag === 'InputQueued') {
      inputs.set(event.inputId, event)
    } else if (event._tag === 'InputAccepted') {
      const input = inputs.get(event.inputId)

      if (inheritsInvitation(event, input, held)) {
        invited.add(event.runId)
      }
    } else if (event._tag === 'RunEnded') {
      event.waits?.forEach(({ id, runId }) => {
        if (invited.has(runId)) {
          held.add(id)
        } else {
          held.delete(id)
        }
      })
    }
  }

  return held
}

const inheritsInvitation = (
  { inputId }: Accepted,
  input: Extract<ThreadEvent, { _tag: 'InputQueued' }> | undefined,
  held: ReadonlySet<number>,
) => followsInvitation(inputId, input) || input?.background?.some(({ id }) => held.has(id))

const resumeWait = (state: HeldRequest, events: ReadonlyArray<ThreadEvent>, event: Accepted) => {
  const input = submittedInput(events, event.inputId)
  const { origin, background } = input?._tag === 'InputQueued' ? input : {}

  if (background?.some(({ id }) => state.waits.includes(id))) {
    const shared = background.some(({ id }) => !state.waits.includes(id))

    if (shared) {
      const privateWaits = invitationWaits(events, event)

      if (background.some(({ id }) => privateWaits.has(id))) {
        return undefined
      }
    }

    return running(event, state.shared || shared)
  }

  return origin || background ? state : undefined
}

const followWait = (
  state: HeldRequest,
  request: InputId,
  events: ReadonlyArray<ThreadEvent>,
  event: ThreadEvent,
  runs: ReadonlySet<RunId>,
): RequestState => {
  const takenOver = {
    _tag: 'ThreadRequestClosed',
    request,
    targetRun: state.runId,
    status: 'taken_over',
  } as const

  if (event._tag === 'QuestionAnswered') {
    return takenOver
  }

  if (event._tag === 'RunCancelled' && event.afterEnd) {
    return lostWait(request, state)
  }

  if (event._tag === 'RunEnded' && event.waits) {
    return remainingWaits(state, request, event, runs)
  }

  if (event._tag !== 'InputAccepted') {
    return state
  }

  return resumeWait(state, events, event) ?? takenOver
}

const followBound = (
  accepted: Accepted,
  events: ReadonlyArray<ThreadEvent>,
  start: number,
): RequestState => {
  const { inputId: request } = accepted
  const runs = new Set([accepted.runId])

  const binding = {
    request,
    statusOnly: followsInvitation(request, submittedInput(events, request)),
  }

  let state: RequestState = running(accepted, false)

  for (let index = start; index < events.length; index += 1) {
    const event = events[index]

    if (event && state._tag === 'Running') {
      state = followRun(state, binding, events, index, event, runs)
    } else if (event && state._tag === 'Held') {
      state = followWait(state, request, events, event, runs)

      if (state._tag === 'Running') {
        runs.add(state.runId)
      }
    } else {
      break
    }
  }

  return state
}

export const followRequest = (
  request: InputId,
  events: ReadonlyArray<ThreadEvent>,
): RequestState => {
  const index = events.findIndex(
    (event) =>
      (event._tag === 'InputAccepted' || event._tag === 'InputWithdrawn') &&
      event.inputId === request,
  )

  const bound = events[index]

  if (bound?._tag === 'InputWithdrawn') {
    return { _tag: 'ThreadRequestClosed', request, status: 'cancelled' }
  }

  if (bound?._tag !== 'InputAccepted') {
    return { _tag: 'Queued' }
  }

  const { runId: targetRun } = bound
  const first = events.find((event) => event._tag === 'InputAccepted' && event.runId === targetRun)

  return first === bound
    ? followBound(bound, events, index + 1)
    : { _tag: 'ThreadRequestClosed', request, targetRun, status: 'taken_over' }
}

export const lostWait = (request: InputId, { runId }: HeldRequest): RequestOutcome => ({
  _tag: 'ThreadRequestClosed',
  request,
  targetRun: runId,
  status: 'cancelled',
})

const decodeResult = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      request: InputId,
      status: ThreadEventData.cases.ThreadRequestClosed.fields.status,
    }),
  ),
)

const consumed = (outcome: ToolOutcome, request: string, events: ReadonlyArray<ThreadEvent>) =>
  outcome._tag === 'Completed' &&
  !isInvitationWait(events, request) &&
  Option.exists(decodeResult(outcome.content), (reply) => reply.request === request)

export const requestWaited = (events: ReadonlyArray<ThreadEvent>, expected: InputId): boolean => {
  const waits = new Map<string, string>()

  for (const event of events) {
    if (
      event._tag === 'ItemCompleted' &&
      event.item._tag === 'ToolCall' &&
      event.item.name === waitThreadName
    ) {
      const args = decodeThreadWait(event.item.arguments)

      if (Option.isSome(args)) {
        waits.set(callKey(event.runId, event.item.toolCallId), args.value.request)
      }
    } else if (event._tag === 'ToolCallFinished') {
      const key = callKey(event.runId, event.toolCallId, event.nested?.cellId)
      const request = waits.get(key)

      waits.delete(key)

      if (request === expected && consumed(event.outcome, request, events)) {
        return true
      }
    }
  }

  return false
}
