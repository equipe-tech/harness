import { ThreadId } from '@harness/contracts/ids'
import type { ResponseId, RunId, ToolCallId } from '@harness/contracts/ids'
import type { ResponseDecision, ThreadEventData } from '@harness/contracts/thread-event'
import { Clock, Deferred, Duration, Effect, Fiber, Option, PubSub, Result, Stream } from 'effect'
import type { Scope, TxReentrantLock } from 'effect'

import { askTool, decodeAsk } from './ask-tool.ts'
import { ProviderError, selectModelSettings } from './model-provider.ts'
import type { ModelProvider, ModelRequest, ProviderEvent } from './model-provider.ts'
import { traceModelResponse } from './model-response-span.ts'
import type { QuotaLedger } from './quota-ledger.ts'
import {
  decodeTask,
  decodeWorkerMessage,
  delegateToolName,
  messageWorkerTool,
  selectionRefusal,
  workerMessageEvent,
} from './task-delegation.ts'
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
  readonly pendingWorkers: ReadonlySet<ThreadId>
  readonly stop: Deferred.Deferred<void>
  readonly compactedForOverflow: boolean
  readonly withheldForRejection: boolean
  readonly retries: number
  readonly startAt: number
  readonly executeCall: ReturnType<typeof makeToolPipeline>
}

type ToolFiber = Fiber.Fiber<void, ThreadStoreError>

type ResponseEnded = Extract<ProviderEvent, { _tag: 'ResponseEnded' }>

type RunWait = Extract<
  ThreadEventData,
  { _tag: 'QuestionAsked' | 'TaskDelegated' | 'WorkerMessaged' }
>

type StagedCall = Extract<ResponseItem, { _tag: 'ToolCall' }>

const unsettledWait = {
  QuestionAsked: 'The response did not finish asking the question.',
  TaskDelegated: 'The response did not finish delegating the task.',
  WorkerMessaged: 'The response did not finish sending the message.',
} as const

const responseDecision = (toolsRan: boolean, end?: ResponseEnded): ResponseDecision => {
  if (toolsRan || end?.unfinished) {
    return 'Continue'
  }

  return end?.stopReason === 'Length' ? 'OutputLimitReached' : 'End'
}

const responseEndEvent = (request: ModelRequest, end: ResponseEnded, toolsRan: boolean) =>
  ({
    _tag: 'ResponseEnded',
    runId: request.runId,
    responseId: request.responseId,
    decision: responseDecision(toolsRan, end),
    model: request.model,
    usage: end.usage,
    ...(end.timing && { timing: end.timing }),
    promptCharacters: promptCharacters(request),
  }) satisfies ThreadEventData

export const responseFailure = ({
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
  taskLimit?: number,
) => {
  const closeItem = (
    { run, request, stop, executeCall }: Streaming,
    item: ResponseItem,
    scope: Scope.Scope,
    stage: Readonly<
      Record<
        'question' | 'task' | 'message',
        (item: StagedCall) => Effect.Effect<void, ThreadStoreError>
      >
    >,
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
        yield* stage.question(item)

        return Option.none<ToolFiber>()
      }

      if (taskLimit !== undefined && name === delegateToolName) {
        yield* stage.task(item)

        return Option.none<ToolFiber>()
      }

      if (taskLimit !== undefined && name === messageWorkerTool.name) {
        yield* stage.message(item)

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
        const { request, stop, startAt, pendingWorkers } = phase
        let ended = Option.none<ReturnType<typeof responseEndEvent>>()
        const waits: Array<RunWait> = []
        let account = Option.getOrUndefined(request.account)
        let toolsRan = false
        let produced = false

        const refuse = (toolCallId: ToolCallId, message: string) =>
          store
            .append(request.threadId, {
              _tag: 'ToolCallFinished',
              runId: request.runId,
              toolCallId,
              outcome: { _tag: 'Failed', message },
            })
            .pipe(Effect.asVoid)

        const workerCalls = () => waits.filter((wait) => wait._tag !== 'QuestionAsked')

        const atCapacity = () =>
          taskLimit !== undefined && pendingWorkers.size + workerCalls().length >= taskLimit

        const workerCallLimit =
          pendingWorkers.size === 0
            ? `One response can make at most ${taskLimit} worker calls. Make the rest after these return.`
            : `At most ${taskLimit} worker calls can be pending at once. Make the rest after these return.`

        const question = ({ toolCallId, arguments: args }: StagedCall) => {
          const decoded = decodeAsk(args)

          if (Result.isFailure(decoded)) {
            return refuse(toolCallId, decoded.failure)
          }

          if (waits.some(({ _tag }) => _tag === 'QuestionAsked')) {
            return refuse(
              toolCallId,
              'Only one ask can be pending at a time. Put every question in one ask.',
            )
          }

          waits.push({
            _tag: 'QuestionAsked',
            runId: request.runId,
            toolCallId,
            questions: decoded.success,
          })

          return Effect.void
        }

        const task = ({ toolCallId, arguments: args }: StagedCall) =>
          Effect.gen(function* () {
            const decoded = decodeTask(args)

            if (Result.isFailure(decoded)) {
              return yield* refuse(toolCallId, decoded.failure)
            }

            if (atCapacity()) {
              return yield* refuse(toolCallId, workerCallLimit)
            }

            const { task: text, model, thinking, speed } = decoded.success

            const selection = {
              model: model ?? request.model,
              thinking: thinking ?? request.thinking,
              speed: speed ?? request.speed,
            }

            const selected = yield* Effect.result(
              selectModelSettings(
                model === undefined
                  ? provider.models
                  : provider.models.filter(({ retired }) => retired !== true),
                selection,
              ),
            )

            if (Result.isFailure(selected)) {
              return yield* refuse(toolCallId, selectionRefusal(selected.failure, selection.model))
            }

            waits.push({
              _tag: 'TaskDelegated',
              runId: request.runId,
              toolCallId,
              worker: ThreadId.make(crypto.randomUUID()),
              task: text,
              settings: selected.success,
            })
          })

        const message = ({ toolCallId, arguments: args }: StagedCall) =>
          Effect.gen(function* () {
            const decoded = decodeWorkerMessage(args)

            if (Option.isNone(decoded)) {
              return yield* refuse(
                toolCallId,
                'Message_worker requires a worker ID and a non-empty text.',
              )
            }

            const { worker } = decoded.value

            if (
              pendingWorkers.has(worker) ||
              workerCalls().some((call) => call.worker === worker)
            ) {
              return yield* refuse(
                toolCallId,
                'A worker takes one message at a time. Send the next message after this one returns.',
              )
            }

            if (atCapacity()) {
              return yield* refuse(toolCallId, workerCallLimit)
            }

            const event = workerMessageEvent(yield* store.read(request.threadId), {
              runId: request.runId,
              toolCallId,
              ...decoded.value,
            })

            if (Option.isNone(event)) {
              return yield* refuse(
                toolCallId,
                `No worker has the ID ${worker}. Use the worker ID from a delegate or message_worker result, or from a worker that the user mentions.`,
              )
            }

            waits.push(event.value)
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

                  account = event.account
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

                const tool = yield* closeItem(phase, event.item, toolScope, {
                  question,
                  task,
                  message,
                })

                toolsRan ||= event.item._tag === 'ToolCall'

                tools.push(...Option.toArray(tool))

                return true
              }
              case 'ResponseEnded': {
                const end = responseEndEvent(request, event, toolsRan)

                if (waits.length === 0) {
                  yield* store.append(request.threadId, end)
                }

                ended = Option.some(end)

                return false
              }
            }
          })

        const remaining = startAt - (yield* Clock.currentTimeMillis)

        if (remaining > 0) {
          yield* Effect.raceFirst(Effect.sleep(Duration.millis(remaining)), Deferred.await(stop))
        }

        const response = yield* traceModelResponse(provider.models, request, (observe) =>
          Stream.suspend(() =>
            Deferred.isDoneUnsafe(stop) ? Stream.empty : provider.stream(request),
          ).pipe(
            Stream.interruptWhen(Deferred.await(stop)),
            Stream.tap(observe),
            Stream.runForEachWhile(receive),
          ),
        ).pipe(Effect.result)

        const interrupted = Deferred.isDoneUnsafe(stop)

        yield* settle

        yield* Fiber.joinAll(tools)

        return {
          response,
          ended,
          decision: Option.isSome(ended) ? ended.value.decision : responseDecision(toolsRan),
          produced,
          toolsRan,
          interrupted,
          waits: waits.map((wait): RunWait =>
            wait._tag !== 'QuestionAsked' && account !== undefined ? { ...wait, account } : wait,
          ),
        }
      }),
    )

  const releaseSession = provider.releaseSession ?? (() => Effect.void)

  const waitingForSiblings = (
    { pendingWorkers, stop }: Streaming,
    { ended, response }: Effect.Success<ReturnType<typeof streamResponse>>,
  ) =>
    pendingWorkers.size > 0 &&
    !Deferred.isDoneUnsafe(stop) &&
    Result.isSuccess(response) &&
    Option.exists(ended, (event) => event.decision !== 'Continue')

  const settleWaits = Effect.fnUntraced(function* (
    phase: Streaming,
    settled: Effect.Success<ReturnType<typeof streamResponse>>,
    closeCells: Effect.Effect<void>,
  ) {
    const { request, stop } = phase
    const { waits, ended: end, response } = settled

    if (waitingForSiblings(phase, settled)) {
      yield* releaseSession(request)

      yield* closeCells

      return true
    }

    if (waits.length === 0) {
      return false
    }

    const stopped = Deferred.isDoneUnsafe(stop)
    let failure: ProviderError | undefined

    if (Option.isSome(end) && Result.isSuccess(response) && !stopped) {
      const released = yield* Effect.result(releaseSession(request))

      if (Result.isSuccess(released)) {
        yield* closeCells

        yield* store.appendBatch(request.threadId, [end.value, ...waits])

        return true
      }

      failure = released.failure
    }

    yield* store.appendBatch(request.threadId, [
      ...Option.toArray(end),
      ...waits.map(({ _tag, runId, toolCallId }): ThreadEventData => ({
        _tag: 'ToolCallFinished',
        runId,
        toolCallId,
        outcome: stopped
          ? { _tag: 'Cancelled' }
          : { _tag: 'Failed', message: failure?.message ?? unsettledWait[_tag] },
      })),
    ])

    if (failure) {
      return yield* failure
    }

    return false
  })

  return { streamResponse, settleWaits }
}
