import type { RunId } from '@harness/contracts/ids'
import type {
  ResponseDecision,
  ResponseOutcome,
  ThreadEvent,
  ThreadEventData,
} from '@harness/contracts/thread-event'
import { Option, Result } from 'effect'

import { ProviderError } from './model-provider.ts'
import type { ModelCapability, ModelRequest, ProviderEvent } from './model-provider.ts'
import type { ThreadStoreError } from './thread-store.ts'

type ResponseEnded = Extract<ProviderEvent, { _tag: 'ResponseEnded' }>

export const responseStarted = (
  { model, thinking, speed, runId, responseId }: ModelRequest,
  models: ReadonlyArray<ModelCapability>,
  retries: number,
): ThreadEventData => {
  const provider = models.find((entry) => entry.id === model)?.provider

  return {
    _tag: 'ResponseStarted',
    runId,
    responseId,
    model,
    thinking,
    speed,
    ...(provider && { provider }),
    attempt: retries + 1,
  }
}

const responseDecision = (toolsRan: boolean, outcome: ResponseOutcome): ResponseDecision => {
  const completed = toolsRan ? 'Continue' : 'End'

  return (
    {
      Completed: completed,
      StopSequence: completed,
      Unfinished: 'Continue',
      ToolUse: toolsRan ? 'Continue' : 'UnknownOutcome',
      OutputLimit: toolsRan ? 'Continue' : 'OutputLimitReached',
      DeadlineExpired: 'DeadlineExpired',
      Interrupted: 'ProviderInterrupted',
      Refusal: 'Refusal',
      Unknown: 'UnknownOutcome',
    } satisfies Record<ResponseOutcome['_tag'], ResponseDecision>
  )[outcome._tag]
}

export const requiresStop = (decision: ResponseDecision) =>
  decision !== 'Continue' && decision !== 'End' && decision !== 'OutputLimitReached'

const failures = {
  OutputLimitReached: 'The answer is incomplete because the model reached its output limit.',
  DeadlineExpired: 'The model reached its response deadline.',
  ProviderInterrupted: 'The provider interrupted the response.',
  Refusal: 'The provider refused the request.',
  UnknownOutcome: 'The provider did not report a recognized response outcome.',
}

export const decisionFailure = (decision: ResponseDecision) =>
  decision === 'End' || decision === 'Continue'
    ? undefined
    : { reason: decision, message: failures[decision] }

export const promptCharacters = ({
  systemPrompt,
  tools,
}: Pick<ModelRequest, 'systemPrompt' | 'tools'>) =>
  systemPrompt.length + JSON.stringify(tools).length

export const responseEndEvent = (request: ModelRequest, end: ResponseEnded, toolsRan: boolean) =>
  ({
    _tag: 'ResponseEnded',
    runId: request.runId,
    responseId: request.responseId,
    outcome: end.outcome,
    decision: responseDecision(toolsRan, end.outcome),
    model: request.model,
    usage: end.usage,
    ...(end.timing && { timing: end.timing }),
    promptCharacters: promptCharacters(request),
  }) satisfies ThreadEventData

const responseFailure = ({
  response,
  ended,
  interrupted,
}: {
  readonly response: Result.Result<void, ProviderError | ThreadStoreError>
  readonly ended: Option.Option<ReturnType<typeof responseEndEvent>>
  readonly interrupted: boolean
}) => {
  if (Result.isFailure(response)) {
    return response.failure
  }

  if (Option.isNone(ended) && !interrupted) {
    return new ProviderError({
      reason: 'MissingResponseEnd',
      message: 'The provider stream ended without a response end.',
    })
  }

  return undefined
}

export const closeResponse = (
  { responseId, runId }: ModelRequest,
  settled: Parameters<typeof responseFailure>[0] & { readonly started: boolean },
) => {
  const failure = responseFailure(settled)
  const open = settled.started && Option.isNone(settled.ended)

  if (!open || failure?._tag === 'ThreadStoreError') {
    return { failure }
  }

  const event: ThreadEventData = failure
    ? { _tag: 'ResponseFailed', runId, responseId, reason: failure.reason }
    : { _tag: 'ResponseInterrupted', runId, responseId, reason: 'Steering' }

  return { failure, event }
}

export const interruptOpenResponse = (
  events: ReadonlyArray<ThreadEvent>,
  runId: RunId | undefined,
  reason: 'Restart' | 'Cancellation',
): ReadonlyArray<ThreadEventData> => {
  const last = events.findLast(
    (event) =>
      (event._tag === 'ResponseStarted' ||
        event._tag === 'ResponseEnded' ||
        event._tag === 'ResponseFailed' ||
        event._tag === 'ResponseInterrupted') &&
      event.runId === runId,
  )

  return last?._tag === 'ResponseStarted'
    ? [{ _tag: 'ResponseInterrupted', runId: last.runId, responseId: last.responseId, reason }]
    : []
}
