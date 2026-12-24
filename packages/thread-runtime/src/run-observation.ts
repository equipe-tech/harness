import { ModelProvider } from '@harness/agent-loop/model-provider'
import type { ModelRequest, ProviderEvent } from '@harness/agent-loop/model-provider'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import type { ResponseId, RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { Array as Arr } from 'effect'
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

const observationGroups = ([first, ...tail]: Arr.NonEmptyReadonlyArray<ProviderEvent>) => {
  let group: Arr.NonEmptyArray<ProviderEvent> = [first]
  const groups: Arr.NonEmptyArray<Arr.NonEmptyArray<ProviderEvent>> = [group]

  for (const event of tail) {
    if (event._tag === 'ResponseEnded' && group[0]._tag === 'ItemClosed' && group.length === 1) {
      group.push(event)
    } else {
      group = [event]

      groups.push(group)
    }
  }

  return groups
}

export const observeRun = Layer.effectContext(
  Effect.gen(function* () {
    const store = yield* ThreadStore
    const provider = yield* ModelProvider
    const observe = yield* RunObserver
    const appends = yield* Semaphore.make(1)

    const observed = <A, E>(
      threadId: ThreadId,
      write: Effect.Effect<A, E>,
      events: (saved: A) => ReadonlyArray<ThreadEvent>,
      guarded = false,
    ) => {
      const notified = Effect.tap(write, (saved) => {
        const notify = Effect.sync(() =>
          events(saved).forEach((event) => observe({ _tag: 'EventAppended', threadId, event })),
        )

        return guarded ? store.afterCommit(notify) : notify
      })

      const unlessOwned = (next: Effect.Effect<A, E>) =>
        Effect.flatMap(store.owned(threadId), (owned) => (owned ? write : next))

      return unlessOwned(appends.withPermit(Effect.uninterruptible(unlessOwned(notified))))
    }

    const afterEvents = (id: ThreadId, notify: () => void) =>
      store.settle(id).pipe(Effect.match({ onSuccess: notify, onFailure: () => undefined }))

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
      ...store,
      own: (id, notify) =>
        store.own(id, (event) => {
          observe({ _tag: 'EventAppended', threadId: id, event })

          notify?.(event)
        }),
      append: (threadId, data, output) =>
        observed(threadId, store.append(threadId, data, output), (event) => [event]),
      startCell: (threadId, data) =>
        observed(threadId, store.startCell(threadId, data), ({ event }) => [event]),
      commitCell: (threadId, data, writes, stopped) =>
        observed(threadId, store.commitCell(threadId, data, writes, stopped), (event) => [event]),
      appendBatch: (threadId, events, lastOutput, ifActive) =>
        observed(
          threadId,
          store.appendBatch(threadId, events, lastOutput, ifActive),
          (saved) => saved,
          ifActive !== undefined,
        ),
    }).pipe(
      Context.add(ModelProvider, {
        ...provider,
        stream: (request) => {
          const { threadId, runId, responseId } = request

          return withHandoff(request).pipe(
            Stream.mapArray(observationGroups),
            Stream.tap(([event]) => {
              if (event._tag === 'TextDelta') {
                const { itemIndex, text } = event

                return afterEvents(threadId, () =>
                  observe({ _tag: 'TextDelta', threadId, runId, responseId, itemIndex, text }),
                )
              }

              if (event._tag === 'ItemClosed' && event.item._tag === 'AssistantText') {
                const { itemIndex } = event

                return afterEvents(threadId, () =>
                  observe({ _tag: 'TextClosed', threadId, runId, responseId, itemIndex }),
                )
              }

              return Effect.void
            }),
            Stream.flattenArray,
          )
        },
      }),
    )
  }),
)
