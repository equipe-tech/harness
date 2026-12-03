import type { ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ToolOutcome } from '@harness/contracts/turn-item'
import { Deferred, Effect, Exit, Fiber, Option, PubSub, Stream, TxReentrantLock } from 'effect'
import type { Scope } from 'effect'

import { ProviderError } from './model-provider.ts'
import type { ModelProvider, ModelRequest, ProviderEvent } from './model-provider.ts'
import type { ResponseItem } from './thread-projections.ts'
import type { ThreadStore, ThreadStoreError } from './thread-store.ts'
import type { ToolRegistry } from './tool-registry.ts'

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
}

type ToolCall = Extract<ResponseItem, { _tag: 'ToolCall' }>

type ToolFiber = Fiber.Fiber<void, ThreadStoreError>

type ResponseEnded = Extract<ProviderEvent, { _tag: 'ResponseEnded' }>

export const makeResponseRunner = (
  store: typeof ThreadStore.Service,
  provider: typeof ModelProvider.Service,
  registry: typeof ToolRegistry.Service,
  deltas: PubSub.PubSub<TextDelta>,
) => {
  const runTool = (
    threadId: ThreadId,
    run: Run,
    call: ToolCall,
  ): Effect.Effect<ToolOutcome, ThreadStoreError> => {
    const tool = registry.get(call.name)

    if (Option.isNone(tool)) {
      return Effect.succeed({ _tag: 'Failed', message: `Unknown tool: ${call.name}` })
    }

    const execute = store
      .append(threadId, {
        _tag: 'ToolCallStarted',
        runId: run.id,
        toolCallId: call.toolCallId,
      })
      .pipe(
        Effect.andThen(
          Effect.suspend(() => tool.value.run(call.arguments)).pipe(
            Effect.match({
              onFailure: (failure): ToolOutcome => ({ _tag: 'Failed', message: failure.message }),
              onSuccess: (content): ToolOutcome => ({ _tag: 'Completed', content }),
            }),
            Effect.catchDefect(() =>
              Effect.succeed<ToolOutcome>({ _tag: 'Failed', message: 'Tool execution failed' }),
            ),
          ),
        ),
      )

    return tool.value.parallel
      ? TxReentrantLock.withReadLock(run.lock, execute)
      : TxReentrantLock.withWriteLock(run.lock, execute)
  }

  const executeCall = (threadId: ThreadId, run: Run, call: ToolCall) =>
    Effect.gen(function* () {
      const cancelled: ToolOutcome = { _tag: 'Cancelled' }

      const exit = yield* Effect.exit(
        Deferred.isDoneUnsafe(run.cancel)
          ? Effect.succeed(cancelled)
          : Effect.raceFirst(
              runTool(threadId, run, call),
              Deferred.await(run.cancel).pipe(Effect.as(cancelled)),
            ),
      )

      const outcome: ToolOutcome = Exit.isSuccess(exit)
        ? exit.value
        : { _tag: 'Failed', message: 'Tool execution failed' }

      yield* store.append(threadId, {
        _tag: 'ToolCallFinished',
        runId: run.id,
        toolCallId: call.toolCallId,
        outcome,
      })

      yield* exit
    }).pipe(Effect.asVoid)

  const closeItem = ({ run, request }: Streaming, item: ResponseItem, scope: Scope.Scope) =>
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

      run.callIds.add(item.toolCallId)

      return Option.some(
        yield* Effect.forkIn(executeCall(threadId, run, item), scope, { startImmediately: true }),
      )
    })

  return (phase: Streaming, settle: Effect.Effect<void>) =>
    Effect.scopedWith((toolScope) =>
      Effect.gen(function* () {
        const tools: Array<ToolFiber> = []
        const { request, stop } = phase
        let ended = Option.none<ResponseEnded>()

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
                const { threadId, runId, responseId } = request

                yield* PubSub.publish(deltas, { threadId, runId, responseId, text: event.text })

                return true
              }
              case 'ItemClosed': {
                const tool = yield* closeItem(phase, event.item, toolScope)

                if (Option.isSome(tool)) {
                  tools.push(tool.value)
                }

                return true
              }
              case 'ResponseEnded': {
                ended = Option.some(event)

                return false
              }
            }
          })

        const response = yield* Stream.suspend(() =>
          Deferred.isDoneUnsafe(stop) ? Stream.empty : provider.stream(request),
        ).pipe(
          Stream.interruptWhen(Deferred.await(stop)),
          Stream.runForEachWhile(receive),
          Effect.result,
        )

        yield* settle

        yield* Fiber.joinAll(tools)

        return {
          response,
          ended,
          toolsRan: tools.length > 0,
          interrupted: Deferred.isDoneUnsafe(stop),
        }
      }),
    )
}
