import { ThreadId } from '@harness/contracts/ids'
import type { ToolCallId } from '@harness/contracts/ids'
import type { ResponseDecision, ThreadEventData } from '@harness/contracts/thread-event'
import { Deferred, Effect, Fiber, Option, Result, Stream, Tracer } from 'effect'

import { askTool, decodeAsk } from './ask-tool.ts'
import { ProviderError, selectModelSettings } from './model-provider.ts'
import type { ModelProvider, ModelRequest, ProviderEvent } from './model-provider.ts'
import { traceModelResponse } from './model-response-span.ts'
import { promptCharacters } from './prompt-characters.ts'
import type { QuotaLedger } from './quota-ledger.ts'
import { stageBatch, stageEvent } from './staged-commands.ts'
import {
  decodeTask,
  decodeWorkerMessage,
  delegateToolName,
  messageWorkerTool,
  selectionRefusal,
  workerMessageEvent,
} from './task-delegation.ts'
import type { Streaming } from './thread-control.ts'
import type { ResponseItem } from './thread-projections.ts'
import type { ThreadStore, ThreadStoreError } from './thread-store.ts'
import type { ToolOutcomeProjection } from './tool-pipeline.ts'

type ResponseEnded = Extract<ProviderEvent, { _tag: 'ResponseEnded' }>

type RunWait = Extract<
  ThreadEventData,
  { _tag: 'QuestionAsked' | 'TaskDelegated' | 'WorkerMessaged' }
>

type StagedCall = Extract<ResponseItem, { _tag: 'ToolCall' }>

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

export const makeResponseRunner = (
  store: typeof ThreadStore.Service,
  provider: typeof ModelProvider.Service,
  project: ToolOutcomeProjection,
  publish: (request: ModelRequest, text: string) => Effect.Effect<unknown>,
  observeQuota: typeof QuotaLedger.Service.observe,
  taskLimit?: number,
) => {
  const streamResponse = (phase: Streaming, settle: Effect.Effect<void>) =>
    Effect.scopedWith((toolScope) =>
      Effect.gen(function* () {
        const tools: Array<Fiber.Fiber<void, ThreadStoreError>> = []
        const { stop, request, pendingWorkers } = phase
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

            const event = workerMessageEvent(yield* store.readForRun(request.threadId), {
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

        const stages = new Map<string, (item: StagedCall) => Effect.Effect<void, ThreadStoreError>>(
          [[askTool.name, question]],
        )

        if (taskLimit !== undefined) {
          stages.set(delegateToolName, task)

          stages.set(messageWorkerTool.name, message)
        }

        const closeItem = Effect.fnUntraced(function* (item: ResponseItem, next?: ResponseEnded) {
          produced = true

          const { threadId, runId, responseId } = request
          const completed = { _tag: 'ItemCompleted', runId, responseId, item } as const
          const end = next && responseEndEvent(request, next, toolsRan || item._tag === 'ToolCall')

          if (item._tag !== 'ToolCall') {
            if (end) {
              yield* stageBatch(store, threadId, [completed, end])

              ended = Option.some(end)
            } else {
              yield* stageEvent(store, threadId, completed)
            }

            return
          }

          const { run, executeCall } = phase
          const { toolCallId, name } = item

          if (run.callIds.has(toolCallId)) {
            return yield* new ProviderError({
              reason: 'DuplicateToolCall',
              message: 'The provider repeated a committed tool call ID.',
            })
          }

          const stage = stages.get(name)

          if (stage) {
            yield* stageEvent(store, threadId, completed)

            run.callIds.add(toolCallId)

            yield* stage(item)
          } else {
            const dispatched = yield* executeCall.dispatch(phase, item, project, toolScope, end)

            run.callIds.add(toolCallId)

            tools.push(dispatched.fiber)

            if (dispatched.endCommitted && end) {
              ended = Option.some(end)
            }
          }

          toolsRan = true
        })

        const receive = Effect.fnUntraced(function* (event: ProviderEvent, next?: ResponseEnded) {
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

              return
            }
            case 'QuotaObserved': {
              return yield* observeQuota(event.observation).pipe(
                Effect.catch(() => Effect.logWarning('Could not store provider quota.')),
              )
            }
            case 'TextDelta': {
              produced = true

              yield* store.settle(request.threadId)

              return yield* publish(request, event.text)
            }
            case 'ItemClosed': {
              return yield* closeItem(event.item, next)
            }
            case 'ResponseEnded': {
              const end = responseEndEvent(request, event, toolsRan)

              if (waits.length === 0) {
                yield* stageEvent(store, request.threadId, end)
              }

              ended = Option.some(end)
            }
          }
        })

        const consume = (observe: (event: ProviderEvent) => Effect.Effect<void>) =>
          Stream.suspend(() =>
            Deferred.isDoneUnsafe(stop) ? Stream.empty : provider.stream(request),
          ).pipe(
            Stream.interruptWhen(Deferred.await(stop)),
            Stream.chunks,
            Stream.runForEachWhile((chunk) =>
              Effect.gen(function* () {
                for (const [index, event] of chunk.entries()) {
                  if (Deferred.isDoneUnsafe(stop)) {
                    return false
                  }

                  yield* observe(event)

                  if (Deferred.isDoneUnsafe(stop)) {
                    return false
                  }

                  const next = chunk[index + 1]

                  const end =
                    event._tag === 'ItemClosed' &&
                    next?._tag === 'ResponseEnded' &&
                    waits.length === 0
                      ? next
                      : undefined

                  yield* receive(event, end)

                  if (Option.isSome(ended)) {
                    if (end) {
                      yield* observe(end)
                    }

                    return false
                  }
                }

                return true
              }),
            ),
          )

        const response = yield* Effect.result(
          (yield* Effect.tracer) === Tracer.nativeTracer
            ? consume(() => Effect.void)
            : traceModelResponse(provider.models, request, consume),
        )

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

  return streamResponse
}

export type Settled = Effect.Success<ReturnType<ReturnType<typeof makeResponseRunner>>>
