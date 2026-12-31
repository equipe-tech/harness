import { ModelProvider } from '@harness/agent-loop/model-provider'
import type { ModelRequest } from '@harness/agent-loop/model-provider'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import type { ResponseId, RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Context, Effect, Layer, Option, Semaphore, Sink, Stream } from 'effect'

export type RunOutput =
  | {
      readonly _tag: 'TextDelta'
      readonly threadId: ThreadId
      readonly runId: RunId
      readonly responseId: ResponseId
      readonly itemIndex?: number | undefined
      readonly text: string
    }
  | {
      readonly _tag: 'TextClosed'
      readonly threadId: ThreadId
      readonly runId: RunId
      readonly responseId: ResponseId
      readonly itemIndex?: number | undefined
    }
  | { readonly _tag: 'EventAppended'; readonly threadId: ThreadId; readonly event: ThreadEvent }

export type InputHandoff = {
  readonly _tag: 'InputHandoff'
  readonly threadId: ThreadId
  readonly sequence: number
  readonly model: string
  readonly account: string | null
}

export class RunObserver extends Context.Service<
  RunObserver,
  (output: RunOutput | InputHandoff) => void
>()('@harness/thread-runtime/RunObserver') {
  static readonly silent = Layer.succeed(RunObserver, () => undefined)
}

export const observeRun = Layer.effectContext(
  Effect.gen(function* () {
    const store = yield* ThreadStore
    const provider = yield* ModelProvider
    const observe = yield* RunObserver
    const appends = yield* Semaphore.make(1)

    const committed = (threadId: ThreadId, event: ThreadEvent) =>
      Effect.sync(() => observe({ _tag: 'EventAppended', threadId, event }))

    const publish = <A, E>(
      threadId: ThreadId,
      write: Effect.Effect<A, E>,
      saved: (written: A) => ReadonlyArray<ThreadEvent>,
    ) =>
      appends.withPermit(
        write.pipe(
          Effect.tap((written) =>
            Effect.forEach(saved(written), (event) => committed(threadId, event), {
              discard: true,
            }),
          ),
          Effect.uninterruptible,
        ),
      )

    const append = <A extends ThreadEvent, E>(threadId: ThreadId, write: Effect.Effect<A, E>) =>
      publish(threadId, write, (event) => [event])

    const batch = <E>(threadId: ThreadId, write: Effect.Effect<ReadonlyArray<ThreadEvent>, E>) =>
      publish(threadId, write, (events) => events)

    const { appendDecisionAnswer } = store

    const withHandoff = (request: ModelRequest) => {
      const stream = provider.stream(request)
      const { threadId, model, firstAcceptedSequence: sequence } = request

      if (sequence === undefined) {
        return stream
      }

      const handoff = (account: string | null) =>
        observe({ _tag: 'InputHandoff', threadId, sequence, model, account })

      if (Option.isSome(request.account) || !provider.bindAtLaunch?.(model)) {
        handoff(Option.getOrNull(request.account))

        return stream
      }

      return Stream.unwrap(
        Effect.gen(function* () {
          const [head, tail] = yield* Stream.peel(stream, Sink.head())

          if (Option.isNone(head)) {
            return tail
          }

          const event = head.value

          if (event._tag === 'AccountBound') {
            return Stream.concat(
              Stream.succeed(event),
              Stream.onStart(
                tail,
                Effect.sync(() => handoff(event.account)),
              ),
            )
          }

          handoff(null)

          return Stream.concat(Stream.succeed(event), tail)
        }),
      )
    }

    return Context.make(ThreadStore, {
      read: store.read,
      readForSequence: store.readForSequence,
      evidence: store.evidence,
      searchLog: store.searchLog,
      readLog: store.readLog,
      readForFollow: store.readForFollow,
      readForRun: store.readForRun,
      acknowledgeWait: store.acknowledgeWait,
      backgroundWaits: store.backgroundWaits,
      awaitedRequests: store.awaitedRequests,
      wakesOnOutcome: store.wakesOnOutcome,
      append: (threadId, data, output) => append(threadId, store.append(threadId, data, output)),
      startCell: (threadId, data) =>
        publish(threadId, store.startCell(threadId, data), ({ event }) => [event]),
      commitCell: (threadId, data, writes, stopped) =>
        append(threadId, store.commitCell(threadId, data, writes, stopped)),
      appendBatch: (threadId, events, lastOutput, unless) =>
        batch(threadId, store.appendBatch(threadId, events, lastOutput, unless)),
      ...(appendDecisionAnswer && {
        appendDecisionAnswer: (id, answer) => batch(id, appendDecisionAnswer(id, answer)),
      }),
    }).pipe(
      Context.add(ModelProvider, {
        ...provider,
        stream: (request) => {
          const { threadId, runId, responseId } = request

          return withHandoff(request).pipe(
            Stream.tap((event) => {
              if (event._tag === 'TextDelta') {
                const { itemIndex, text } = event

                return Effect.sync(() =>
                  observe({ _tag: 'TextDelta', threadId, runId, responseId, itemIndex, text }),
                )
              }

              if (event._tag === 'ItemClosed' && event.item._tag === 'AssistantText') {
                const { itemIndex } = event

                return Effect.sync(() =>
                  observe({ _tag: 'TextClosed', threadId, runId, responseId, itemIndex }),
                )
              }

              return Effect.void
            }),
          )
        },
      }),
    )
  }),
)
