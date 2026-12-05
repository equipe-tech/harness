import type { ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Clock, Deferred, Duration, Effect, Fiber, Option, PubSub, Stream } from 'effect'
import type { Scope, TxReentrantLock } from 'effect'

import { ProviderError } from './model-provider.ts'
import type { ModelProvider, ModelRequest, ProviderEvent } from './model-provider.ts'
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
  readonly retries: number
  readonly startAt: number
  readonly executeCall: ReturnType<typeof makeToolPipeline>
}

type ToolFiber = Fiber.Fiber<void, ThreadStoreError>

type ResponseEnded = Extract<ProviderEvent, { _tag: 'ResponseEnded' }>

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
) => {
  const closeItem = (
    { run, request, stop, executeCall }: Streaming,
    { item, itemIndex }: Extract<ProviderEvent, { _tag: 'ItemClosed' }>,
    scope: Scope.Scope,
  ) =>
    Effect.gen(function* () {
      const { threadId, runId, responseId } = request

      if (item._tag === 'ToolCall' && run.callIds.has(item.toolCallId)) {
        return yield* new ProviderError({
          reason: 'DuplicateToolCall',
          message: 'The provider repeated a committed tool call ID.',
        })
      }

      const completed = { _tag: 'ItemCompleted', runId, responseId, item } as const

      yield* store.append(
        threadId,
        itemIndex === undefined ? completed : { ...completed, itemIndex },
      )

      if (item._tag !== 'ToolCall') {
        return Option.none<ToolFiber>()
      }

      const { toolCallId, name, arguments: args } = item

      run.callIds.add(toolCallId)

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

  return (phase: Streaming, settle: Effect.Effect<void>) =>
    Effect.scopedWith((toolScope) =>
      Effect.gen(function* () {
        const tools: Array<ToolFiber> = []
        const { request, stop, startAt } = phase
        let ended = Option.none<ResponseEnded>()
        let produced = false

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
              case 'TextDelta': {
                produced = true

                const { threadId, runId, responseId } = request

                yield* PubSub.publish(deltas, { threadId, runId, responseId, text: event.text })

                return true
              }
              case 'ItemClosed': {
                produced = true

                const tool = yield* closeItem(phase, event, toolScope)

                if (Option.isSome(tool)) {
                  tools.push(tool.value)
                }

                return true
              }
              case 'ResponseEnded': {
                yield* store.append(request.threadId, {
                  _tag: 'ResponseEnded',
                  runId: request.runId,
                  responseId: request.responseId,
                  model: request.model,
                  usage: event.usage,
                  promptCharacters: promptCharacters(request),
                })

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

        return { response, ended, produced, toolsRan: tools.length > 0, interrupted }
      }),
    )
}
