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
    case 'RunEnded':
      return event.failure ? 'failed' : 'completed'
    default:
      return undefined
  }
}

const boundOutcome = (
  accepted: Extract<ThreadEvent, { _tag: 'InputAccepted' }>,
  events: ReadonlyArray<ThreadEvent>,
  results: boolean,
): RequestOutcome | 'waiting' | 'pending' => {
  const { inputId: request, runId: targetRun } = accepted
  const bound = { _tag: 'ThreadRequestClosed', request, targetRun } as const
  let waiting = false

  for (const [index, event] of events.entries()) {
    if (!('runId' in event) || event.runId !== targetRun) {
      continue
    }

    if (event._tag === 'QuestionAsked') {
      waiting = true
    }

    const status = stopStatus(event)

    if (status) {
      const closed = { ...bound, status }

      if (status !== 'completed' || !results) {
        return closed
      }

      const answer = finalAnswer(events.slice(0, index), targetRun)

      return answer ? { ...closed, answer } : closed
    }
  }

  return waiting ? 'waiting' : 'pending'
}

export const requestOutcome = (
  { request }: ThreadRequest,
  events: ReadonlyArray<ThreadEvent>,
  results: boolean,
): RequestOutcome | 'waiting' | 'pending' => {
  const bound = events.find(
    (event) =>
      (event._tag === 'InputAccepted' || event._tag === 'InputWithdrawn') &&
      event.inputId === request,
  )

  if (bound?._tag === 'InputWithdrawn') {
    return { _tag: 'ThreadRequestClosed', request, status: 'cancelled' }
  }

  if (bound?._tag !== 'InputAccepted') {
    return 'pending'
  }

  const targetRun = bound.runId
  const first = events.find((event) => event._tag === 'InputAccepted' && event.runId === targetRun)

  if (first !== bound) {
    return { _tag: 'ThreadRequestClosed', request, targetRun, status: 'taken_over' }
  }

  return boundOutcome(bound, events.slice(events.indexOf(bound) + 1), results)
}

const decodeResult = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      request: Schema.optionalKey(InputId),
      status: ThreadEventData.cases.ThreadRequestClosed.fields.status,
    }),
  ),
)

const consumed = (outcome: ToolOutcome, request: string) =>
  outcome._tag === 'Completed' &&
  Option.exists(
    decodeResult(outcome.content),
    (reply) => reply.request === undefined || reply.request === request,
  )

export function* consumedThreadWaits(events: ReadonlyArray<ThreadEvent>) {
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
