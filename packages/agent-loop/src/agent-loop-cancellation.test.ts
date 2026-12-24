import { expect, test } from 'bun:test'

import { InputId } from '@harness/contracts/ids'
import type { Supervisor } from 'effect'
import { Deferred, Effect, Fiber, Function, Layer, Semaphore, Stream } from 'effect'

import {
  loopLayer,
  responseEnded,
  scriptedProvider,
  signal,
  stop,
  thread,
  toolCall,
} from './agent-loop.fixture.ts'
import { AgentLoop } from './agent-loop.ts'
import { ModelProvider } from './model-provider.ts'
import { ThreadStore, ThreadStoreError } from './thread-store.ts'

const queuedInput = InputId.make('queued')

const claimDuringEnd = () => {
  const ended = Deferred.makeUnsafe<void>()
  const claimed = Deferred.makeUnsafe<void>()
  const advanceQueued = Deferred.makeUnsafe<void>()

  const layer = Layer.effect(
    ThreadStore,
    Effect.map(ThreadStore, (store) =>
      ThreadStore.of({
        ...store,
        append: (id, event, output) =>
          store
            .append(id, event, output)
            .pipe(
              Effect.tap(() =>
                event._tag === 'ResponseEnded'
                  ? signal(ended).pipe(Effect.andThen(Deferred.await(claimed)))
                  : Effect.void,
              ),
            ),
        appendBatch: (id, events, output) =>
          store
            .appendBatch(id, events, output)
            .pipe(
              Effect.tap(() =>
                events.some(
                  (event) => event._tag === 'InputAccepted' && event.inputId === queuedInput,
                )
                  ? signal(claimed).pipe(Effect.andThen(Deferred.await(advanceQueued)))
                  : Effect.void,
              ),
            ),
      }),
    ),
  ).pipe(Layer.provide(ThreadStore.sqlite(':memory:')))

  const supervisor: Supervisor.Supervisor = {
    onStart: Function.constVoid,
    onEnd: Function.constVoid,
    onUnblock: Function.constVoid,
    onBlock: (_fiber, blockedOn) => {
      if (Deferred.isDoneUnsafe(claimed) && Semaphore.isSemaphore(blockedOn)) {
        queueMicrotask(() => Deferred.doneUnsafe(advanceQueued, Effect.void))
      }
    },
  }

  return { ended, layer, supervisor }
}

test('cancels a claimed input before a committed end advances', async () => {
  const provider = scriptedProvider([stop])
  const { ended, layer, supervisor } = claimDuringEnd()
  const discarded = Deferred.makeUnsafe<void>()

  const model = Layer.effect(
    ModelProvider,
    Effect.map(ModelProvider, (service) => ({
      ...service,
      discardToolExchange: () => signal(discarded).pipe(Effect.asVoid),
    })),
  ).pipe(Layer.provide(provider.layer))

  const events = await Effect.gen(function* () {
    const loop = yield* AgentLoop
    const store = yield* ThreadStore

    yield* loop.submit(thread, 'first', 'Interrupt')

    const running = yield* loop
      .run(thread)
      .pipe(Effect.withSupervisor(supervisor), Effect.forkScoped)

    yield* Deferred.await(ended)

    yield* loop.submit(thread, 'next', 'FollowUp', queuedInput)

    yield* loop.cancelInput(thread, queuedInput)

    expect(Deferred.isDoneUnsafe(discarded)).toBe(true)

    yield* Fiber.join(running)

    return yield* store.read(thread)
  }).pipe(
    Effect.scoped,
    Effect.provide(loopLayer(model, [], layer)),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

  const { runId: active } = provider.requestAt(0)

  expect(events).toMatchObject([
    { _tag: 'InputQueued' },
    { _tag: 'InputAccepted', runId: active },
    { _tag: 'ResponseEnded', runId: active, decision: 'End' },
    { _tag: 'InputQueued', inputId: queuedInput },
    { _tag: 'InputAccepted', inputId: queuedInput, runId: active },
    { _tag: 'RunCancelled', runId: active },
  ])

  expect(provider.requests).toHaveLength(1)
})

test('parks a saved question without another run read and cancels it once while idle', async () => {
  const provider = scriptedProvider([
    () =>
      Stream.make(
        toolCall('ask', 'folder', { questions: [{ question: 'Which folder?' }] }),
        responseEnded('ToolUse'),
      ),
  ])

  const layer = Layer.effect(
    ThreadStore,
    Effect.map(ThreadStore, (store) =>
      ThreadStore.of({
        ...store,
        readForRun: (...args) =>
          store.readForRun(...args).pipe(
            Effect.tap((events) =>
              events.at(-1)?._tag === 'QuestionAsked'
                ? new ThreadStoreError({
                    operation: 'read',
                    cause: new Error('Unexpected read after a saved wait'),
                  })
                : Effect.void,
            ),
          ),
      }),
    ),
  ).pipe(Layer.provide(ThreadStore.sqlite(':memory:')))

  const { parked, cancelled } = await Effect.gen(function* () {
    const loop = yield* AgentLoop
    const store = yield* ThreadStore
    const input = yield* loop.submit(thread, 'choose', 'Interrupt')

    yield* loop.run(thread)

    const saved = yield* store.read(thread)

    yield* loop.cancelInput(thread, input)

    yield* loop.cancelInput(thread, input)

    return { parked: saved, cancelled: (yield* store.read(thread)).slice(saved.length) }
  }).pipe(
    Effect.provide(loopLayer(provider.layer, [], layer)),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

  const { runId: active } = provider.requestAt(0)

  expect(parked.slice(-2)).toMatchObject([
    { _tag: 'ResponseEnded', runId: active, decision: 'Continue' },
    { _tag: 'QuestionAsked', runId: active, toolCallId: 'folder' },
  ])

  expect(cancelled).toMatchObject([
    {
      _tag: 'ToolCallFinished',
      runId: active,
      toolCallId: 'folder',
      outcome: { _tag: 'Cancelled' },
    },
    { _tag: 'RunCancelled', runId: active },
  ])
})
