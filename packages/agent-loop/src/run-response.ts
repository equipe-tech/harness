import type { ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Clock, Deferred, Duration, Effect, Fiber, Option, PubSub, Result, Stream } from 'effect'
import type { Scope, TxReentrantLock } from 'effect'

import { askTool, decodeAsk } from './ask-tool.ts'
import { ProviderError } from './model-provider.ts'
import type { ModelProvider, ModelRequest, ProviderEvent } from './model-provider.ts'
import type { QuotaLedger } from './quota-ledger.ts'
import type { ResponseItem } from './thread-projections.ts'
import type { ThreadStore, ThreadStoreError } from './thread-store.ts'
import type { makeToolPipeline, ToolOutcomeProjection } from './tool-pipeline.ts'

export type TextDelta = {
  readonly threadId: ThreadId
  readonly runId: RunId
  readonly responseId: ResponseId
  readonly text: string
}

export type Run = {
  readonly id: RunId
  readonly lock: TxReentrantLock.TxReentrantLock
  readonly cancel: Deferred.Deferred<void>
  readonly done: Deferred.Deferred<void>
  readonly callIds: Set<ToolCallId>
}

export type Streaming = {
  readonly _tag: 'Streaming'
  readonly run: Run
  readonly request: ModelRequest
  readonly stop: Deferred.Deferred<void>
  readonly compactedForOverflow: boolean
  readonly withheldForRejection: boolean
  readonly retries: number
  readonly startAt: number
  readonly executeCall: ReturnType<typeof makeToolPipeline>
}

type ToolFiber = Fiber.Fiber<void, ThreadStoreError>

type ResponseEnded = Extract<ProviderEvent, { _tag: 'ResponseEnded' }>

type QuestionAsked = Extract<ThreadEventData, { _tag: 'QuestionAsked' }>

const responseEndEvent = (request: ModelRequest, { usage }: ResponseEnded) =>
  ({
    _tag: 'ResponseEnded',
    runId: request.runId,
    responseId: request.responseId,
    model: request.model,
    usage,
    promptCharacters: promptCharacters(request),
  }) satisfies ThreadEventData

export const responseFailure = ({
  response,
  ended,
  interrupted,
}: {
  readonly response: Result.Result<void, ProviderError | ThreadStoreError>
  readonly ended: Option.Option<ResponseEnded>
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

export const promptCharacters = ({
  systemPrompt,
  tools,
}: Pick<ModelRequest, 'systemPrompt' | 'tools'>) =>
  systemPrompt.length + JSON.stringify(tools).length

export const makeResponseRunner = (
  store: typeof ThreadStore.Service,
  provider: typeof ModelProvider.Service,
  project: ToolOutcomeProjection,
  deltas: PubSub.PubSub<TextDelta>,
  observeQuota: typeof QuotaLedger.Service.observe,
) => {
  const closeItem = (
    { run, request, stop, executeCall }: Streaming,
    item: ResponseItem,
    scope: Scope.Scope,
    stageQuestion: (
      item: Extract<ResponseItem, { _tag: 'ToolCall' }>,
    ) => Effect.Effect<void, ThreadStoreError>,
  ) =>
    Effect.gen(function* () {
      const { threadId, runId, responseId } = request

      if (item._tag === 'ToolCall' && run.callIds.has(item.toolCallId)) {
        return yield* new ProviderError({
          reason: 'DuplicateToolCall',
          message: 'The provider repeated a committed tool call ID.',
        })
      }

      yield* store.append(threadId, { _tag: 'ItemCompleted', runId, responseId, item })

      if (item._tag !== 'ToolCall') {
        return Option.none<ToolFiber>()
      }

      const { toolCallId, name, arguments: args } = item

      run.callIds.add(toolCallId)

      if (name === askTool.name) {
        yield* stageQuestion(item)

        return Option.none<ToolFiber>()
      }

      return Option.some(
        yield* Effect.forkIn(
          executeCall(threadId, run, { toolCallId, name, arguments: args }, project, stop).pipe(
            Effect.asVoid,
          ),
          scope,
          { startImmediately: true },
        ),
      )
    })

  const streamResponse = (phase: Streaming, settle: Effect.Effect<void>) =>
    Effect.scopedWith((toolScope) =>
      Effect.gen(function* () {
        const tools: Array<ToolFiber> = []
        const { request, stop, startAt } = phase
        let ended = Option.none<ResponseEnded>()
        let question: QuestionAsked | undefined
        let asked = false
        let produced = false

        const stageQuestion = ({
          toolCallId,
          arguments: args,
        }: Extract<ResponseItem, { _tag: 'ToolCall' }>) =>
          Effect.gen(function* () {
            const { threadId, runId } = request
            const decoded = decodeAsk(args)

            asked = true

            if (Option.isSome(decoded) && question === undefined) {
              const { question: text, options = [] } = decoded.value

              question = { _tag: 'QuestionAsked', runId, toolCallId, question: text, options }

              return
            }

            yield* store.append(threadId, {
              _tag: 'ToolCallFinished',
              runId,
              toolCallId,
              outcome: {
                _tag: 'Failed',
                message: Option.isNone(decoded)
                  ? 'Ask requires a non-empty question and optional text options.'
                  : 'Only one question can be pending at a time.',
              },
            })
          })

        const receive = (event: ProviderEvent) =>
          Effect.gen(function* () {
            if (Deferred.isDoneUnsafe(stop)) {
              return false
            }

            switch (event._tag) {
              case 'AccountBound': {
                if (Option.isNone(request.account)) {
                  yield* store.append(request.threadId, {
                    _tag: 'ProviderAccountBound',
                    runId: request.runId,
                    account: event.account,
                  })
                }

                return true
              }
              case 'QuotaObserved': {
                yield* observeQuota(event.observation).pipe(
                  Effect.catch(() => Effect.logWarning('Could not store provider quota.')),
                )

                return true
              }
              case 'TextDelta': {
                produced = true

                const { threadId, runId, responseId } = request

                yield* PubSub.publish(deltas, { threadId, runId, responseId, text: event.text })

                return true
              }
              case 'ItemClosed': {
                produced = true

                const tool = yield* closeItem(phase, event.item, toolScope, stageQuestion)

                if (Option.isSome(tool)) {
                  tools.push(tool.value)
                }

                return true
              }
              case 'ResponseEnded': {
                if (question === undefined) {
                  yield* store.append(request.threadId, responseEndEvent(request, event))
                }

                ended = Option.some(event)

                return false
              }
            }
          })

        const remaining = startAt - (yield* Clock.currentTimeMillis)

        if (remaining > 0) {
          yield* Effect.raceFirst(Effect.sleep(Duration.millis(remaining)), Deferred.await(stop))
        }

        const response = yield* Stream.suspend(() =>
          Deferred.isDoneUnsafe(stop) ? Stream.empty : provider.stream(request),
        ).pipe(
          Stream.interruptWhen(Deferred.await(stop)),
          Stream.runForEachWhile(receive),
          Effect.result,
        )

        const interrupted = Deferred.isDoneUnsafe(stop)

        yield* settle

        yield* Fiber.joinAll(tools)

        return {
          response,
          ended,
          produced,
          toolsRan: asked || tools.length > 0,
          interrupted,
          question,
        }
      }),
    )

  const releaseSession = provider.releaseSession ?? (() => Effect.void)

  const settleQuestion = Effect.fnUntraced(function* (
    { request, stop }: Streaming,
    { question, ended, response }: Effect.Success<ReturnType<typeof streamResponse>>,
    closeCells: Effect.Effect<void>,
  ) {
    if (question === undefined) {
      return false
    }

    const end = Option.map(ended, (event) => responseEndEvent(request, event))
    const stopped = Deferred.isDoneUnsafe(stop)
    let failure: ProviderError | undefined

    if (Option.isSome(end) && Result.isSuccess(response) && !stopped) {
      const released = yield* Effect.result(releaseSession(request))

      if (Result.isSuccess(released)) {
        yield* closeCells

        yield* store.appendBatch(request.threadId, [end.value, question])

        return true
      }

      failure = released.failure
    }

    yield* store.appendBatch(request.threadId, [
      ...Option.toArray(end),
      {
        _tag: 'ToolCallFinished',
        runId: question.runId,
        toolCallId: question.toolCallId,
        outcome: stopped
          ? { _tag: 'Cancelled' }
          : {
              _tag: 'Failed',
              message: failure?.message ?? 'The response did not finish asking the question.',
            },
      },
    ])

    if (failure) {
      return yield* failure
    }

    return false
  })

  return { streamResponse, settleQuestion }
}
