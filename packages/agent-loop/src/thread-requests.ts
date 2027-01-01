import { InputId } from '@harness/contracts/ids'
import type { RunId } from '@harness/contracts/ids'
import { ThreadEventData } from '@harness/contracts/thread-event'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { ToolOutcome } from '@harness/contracts/turn-item'
import { Iterable, Option, Schema } from 'effect'

import { callKey } from './cell-collection.ts'
import { clipExcerpt } from './event-text.ts'
import { lastAssistantText } from './task-delegation.ts'
import { decodeThreadWait, waitThreadName } from './thread-coordination.ts'
import { submittedInput } from './thread-projections.ts'

export type ThreadRequest = Extract<ThreadEvent, { _tag: 'ThreadRequested' }>

export type RequestOutcome = Extract<ThreadEventData, { _tag: 'ThreadRequestClosed' }>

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
}

type RequestState = RequestOutcome | { readonly _tag: 'Queued' } | RunningRequest | HeldRequest

type Accepted = Extract<ThreadEvent, { _tag: 'InputAccepted' }>

type RequestPolicy = 'Shared' | 'Exclusive'

const startsRun = (accepted: Accepted, events: ReadonlyArray<ThreadEvent>) =>
  events.find((event) => event._tag === 'InputAccepted' && event.runId === accepted.runId) ===
  accepted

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

const followRun = (
  state: RunningRequest,
  request: InputId,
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

  const status = stopStatus(event)

  if (!status) {
    return state
  }

  const closed = { _tag: 'ThreadRequestClosed', request, targetRun: runId, status } as const

  if (status !== 'completed') {
    return closed
  }

  const waits = ownWaits(event, runs)

  if (waits.length > 0) {
    return { _tag: 'Held', runId, waits, shared: state.shared }
  }

  const answer = finalAnswer(events.slice(0, index), runId)

  return answer ? { ...closed, answer } : closed
}

const resumeWait = (state: HeldRequest, event: Accepted, events: ReadonlyArray<ThreadEvent>) => {
  const input = submittedInput(events, event.inputId)
  const { origin, background } = input?._tag === 'InputQueued' ? input : {}

  if (background?.some(({ id }) => state.waits.includes(id))) {
    return running(event, state.shared || background.some(({ id }) => !state.waits.includes(id)))
  }

  return origin || background ? state : undefined
}

const followWait = (
  state: HeldRequest,
  request: InputId,
  events: ReadonlyArray<ThreadEvent>,
  event: ThreadEvent,
  policy: RequestPolicy,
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

  if (event._tag !== 'InputAccepted') {
    return state
  }

  const next = resumeWait(state, event, events)

  if (
    policy === 'Exclusive' &&
    next?._tag === 'Running' &&
    (next.shared || !startsRun(event, events))
  ) {
    return takenOver
  }

  return next ?? takenOver
}

const followBound = (
  accepted: Accepted,
  events: ReadonlyArray<ThreadEvent>,
  start: number,
  policy: RequestPolicy,
): RequestState => {
  const { inputId: request } = accepted
  const runs = new Set([accepted.runId])
  let state: RequestState = running(accepted, false)

  for (let index = start; index < events.length; index += 1) {
    const event = events[index]

    if (event && state._tag === 'Running') {
      state = followRun(state, request, events, index, event, runs)
    } else if (event && state._tag === 'Held') {
      state = followWait(state, request, events, event, policy)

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
  policy: RequestPolicy = 'Shared',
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

  return startsRun(bound, events)
    ? followBound(bound, events, index + 1, policy)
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

const consumed = (outcome: ToolOutcome, request: string) =>
  outcome._tag === 'Completed' &&
  Option.exists(decodeResult(outcome.content), (reply) => reply.request === request)

function* consumedThreadWaits(events: ReadonlyArray<ThreadEvent>) {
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

      if (request && consumed(event.outcome, request)) {
        yield request
      }
    }
  }
}

export const requestWaited = (events: ReadonlyArray<ThreadEvent>, request: InputId): boolean =>
  Iterable.contains(consumedThreadWaits(events), request)
