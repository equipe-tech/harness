import { ModelProvider } from '@harness/agent-loop/model-provider'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import type { ResponseId, RunId, ThreadId } from '@harness/contracts/ids'
import type { ModelUsage, ThreadEvent } from '@harness/contracts/thread-event'
import { Context, Effect, Layer, PubSub, Ref, Semaphore, Stream } from 'effect'
import type { Scope } from 'effect'

export type RunOutput =
  | {
      readonly _tag: 'TextDelta'
      readonly threadId: ThreadId
      readonly runId: RunId
      readonly responseId: ResponseId
      readonly text: string
    }
  | { readonly _tag: 'EventAppended'; readonly threadId: ThreadId; readonly event: ThreadEvent }

type RunUsage = ModelUsage & { readonly responses: number }

export class RunObservation extends Context.Service<
  RunObservation,
  {
    readonly subscribe: Effect.Effect<PubSub.Subscription<RunOutput>, never, Scope.Scope>
    readonly usage: Effect.Effect<RunUsage>
  }
>()('@harness/thread-runtime/RunObservation') {}

export const observeRun = Layer.effectContext(
  Effect.gen(function* () {
    const store = yield* ThreadStore
    const provider = yield* ModelProvider
    const output = yield* Effect.acquireRelease(PubSub.unbounded<RunOutput>(), PubSub.shutdown)
    const appends = yield* Semaphore.make(1)

    const usage = yield* Ref.make<RunUsage>({
      responses: 0,
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
    })

    const publish = (threadId: ThreadId, event: ThreadEvent) =>
      PubSub.publish(output, { _tag: 'EventAppended', threadId, event })

    return Context.make(RunObservation, {
      subscribe: PubSub.subscribe(output),
      usage: Ref.get(usage),
    }).pipe(
      Context.add(ThreadStore, {
        read: store.read,
        append: (threadId, data) =>
          appends.withPermit(
            store.append(threadId, data).pipe(
              Effect.tap((event) => publish(threadId, event)),
              Effect.uninterruptible,
            ),
          ),
        appendBatch: (threadId, events) =>
          appends.withPermit(
            store
              .appendBatch(threadId, events)
              .pipe(
                Effect.tap(Effect.forEach((event) => publish(threadId, event), { discard: true })),
                Effect.uninterruptible,
              ),
          ),
      }),
      Context.add(ModelProvider, {
        ...provider,
        stream: (request) =>
          provider.stream(request).pipe(
            Stream.tap((event) => {
              switch (event._tag) {
                case 'TextDelta':
                  return PubSub.publish(output, {
                    ...event,
                    threadId: request.threadId,
                    runId: request.runId,
                    responseId: request.responseId,
                  }).pipe(Effect.asVoid)
                case 'ResponseEnded':
                  return Ref.update(usage, (total) => ({
                    responses: total.responses + 1,
                    input: total.input + event.usage.input,
                    output: total.output + event.usage.output,
                    cacheRead: total.cacheRead + event.usage.cacheRead,
                    cacheWrite: total.cacheWrite + event.usage.cacheWrite,
                  }))
                default:
                  return Effect.void
              }
            }),
          ),
      }),
    )
  }),
)
