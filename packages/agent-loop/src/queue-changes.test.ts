import { expect, test } from 'bun:test'

import { InputId } from '@harness/contracts/ids'
import { Deferred, Effect, Fiber, Stream } from 'effect'

import {
  assistantText,
  responseEnded,
  runWithLoop,
  scriptedProvider,
  signal,
  stop,
  thread,
} from './agent-loop.fixture.ts'
import { AgentLoop } from './agent-loop.ts'
import { ProviderError } from './model-provider.ts'
import type { QueueRequest } from './queue-changes.ts'
import { queuedMessages } from './thread-projections.ts'
import { ThreadStore } from './thread-store.ts'

const first = InputId.make('first')
const second = InputId.make('second')

const edit = (version: InputId, text: string): QueueRequest['change'] => ({
  _tag: 'Edit',
  version,
  text,
  mentions: [],
})

const whileRunning = async <A, E>(program: Effect.Effect<A, E, AgentLoop | ThreadStore>) => {
  const waiting = Deferred.makeUnsafe<void>()
  const release = Deferred.makeUnsafe<void>()

  const provider = scriptedProvider([
    () =>
      Stream.fromEffect(
        signal(waiting).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.as(assistantText('answer')),
        ),
      ).pipe(Stream.concat(Stream.make(responseEnded()))),
    ...Array.from({ length: 5 }, () => stop),
  ])

  const result = await runWithLoop(
    provider.layer,
    [],
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      yield* loop.submit(thread, 'start', 'Interrupt')

      const running = yield* loop.run(thread).pipe(Effect.forkScoped)

      yield* Deferred.await(waiting)

      yield* loop.submit(thread, 'one', 'FollowUp', first)

      yield* loop.submit(thread, 'two', 'FollowUp', second)

      const value = yield* program

      yield* signal(release)

      yield* Fiber.join(running)

      return { value, events: yield* store.read(thread) }
    }),
  )

  const delivered = result.events.flatMap((event) => {
    const input =
      event._tag === 'InputAccepted' &&
      result.events.find(
        (queued) => queued._tag === 'InputQueued' && queued.inputId === event.inputId,
      )

    return input && input._tag === 'InputQueued' ? [{ text: input.text, runId: event.runId }] : []
  })

  return {
    value: result.value,
    texts: delivered.map(({ text }) => text),
    runs: new Set(delivered.map(({ runId }) => runId)).size,
  }
}

const change = (item: InputId, inputId: string, request: QueueRequest['change']) =>
  Effect.flatMap(AgentLoop, (loop) =>
    loop.changeQueue(thread, { item, inputId: InputId.make(inputId), change: request }),
  )

test('the second window to edit the same version is refused and its text is never sent', async () => {
  const { value, texts } = await whileRunning(
    Effect.all([
      change(first, 'edit-a', edit(first, 'one from A')),
      change(first, 'edit-b', edit(first, 'one from B')),
      change(first, 'edit-a', edit(first, 'one from A')),
    ]),
  )

  expect(value.map(({ outcome }) => outcome)).toEqual(['Changed', 'Edited', 'Changed'])
  expect(texts).toEqual(['start', 'one from A', 'two'])
})

test('a move keeps an edit that is open on the same message valid', async () => {
  const { value, texts, runs } = await whileRunning(
    Effect.all([
      change(second, 'move', { _tag: 'Move', before: first }),
      change(second, 'edit', edit(second, 'two edited')),
    ]),
  )

  expect(value.map(({ outcome }) => outcome)).toEqual(['Changed', 'Changed'])
  expect(texts).toEqual(['start', 'two edited', 'one'])
  expect(runs).toBe(3)
})

test('a removed message is gone for every later change', async () => {
  const { value, texts } = await whileRunning(
    Effect.all([
      change(first, 'remove', { _tag: 'Remove' }),
      change(first, 'edit', edit(first, 'late')),
      change(first, 'send', { _tag: 'Send' }),
      change(second, 'move', { _tag: 'Move', before: first }),
    ]),
  )

  expect(value.map(({ outcome }) => outcome)).toEqual(['Changed', 'Gone', 'Gone', 'Gone'])
  expect(texts).toEqual(['start', 'two'])
})

test('send now joins the live run once and leaves the rest queued', async () => {
  const { value, texts, runs } = await whileRunning(
    Effect.gen(function* () {
      const sent = yield* change(second, 'send', { _tag: 'Send' })
      const repeated = yield* change(second, 'send', { _tag: 'Send' })
      const store = yield* ThreadStore
      const left = queuedMessages(yield* store.read(thread)).map(({ text }) => text)

      return { sent, repeated, left }
    }),
  )

  expect(value).toEqual({
    sent: { outcome: 'Changed', starts: false },
    repeated: { outcome: 'Changed', starts: false },
    left: ['one'],
  })

  expect(texts).toEqual(['start', 'two', 'one'])
  expect(runs).toBe(2)
})

test('a change that arrives after the message was accepted reports it gone', async () => {
  const provider = scriptedProvider([stop])

  const outcome = await runWithLoop(
    provider.layer,
    [],
    Effect.gen(function* () {
      const loop = yield* AgentLoop

      yield* loop.submit(thread, 'one', 'FollowUp', first)

      yield* loop.run(thread)

      return yield* change(first, 'edit', edit(first, 'late'))
    }),
  )

  expect(outcome).toEqual({ outcome: 'Gone', starts: false })
  expect(provider.requests).toHaveLength(1)
})

test('a usage limit keeps the queue behind the paused run until that run ends', async () => {
  const waiting = Deferred.makeUnsafe<void>()
  const release = Deferred.makeUnsafe<void>()

  const provider = scriptedProvider([
    () =>
      Stream.fromEffect(
        signal(waiting).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.andThen(
            Effect.fail(
              new ProviderError({ reason: 'UsageLimitReached', message: 'Limit reached.' }),
            ),
          ),
        ),
      ),
    stop,
    stop,
  ])

  const { paused, edited, events } = await runWithLoop(
    provider.layer,
    [],
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      yield* loop.submit(thread, 'start', 'Interrupt', InputId.make('start'))

      const running = yield* loop.run(thread).pipe(Effect.flip, Effect.forkScoped)

      yield* Deferred.await(waiting)

      yield* loop.submit(thread, 'one', 'FollowUp', first)

      yield* signal(release)

      yield* Fiber.join(running)

      const paused = queuedMessages(yield* store.read(thread)).map(({ text }) => text)
      const edited = yield* change(first, 'edit', edit(first, 'one edited'))

      yield* loop.run(thread)

      return { paused, edited, events: yield* store.read(thread) }
    }),
  )

  const runs = provider.requests.map(({ runId }) => runId)

  expect(events.find(({ _tag }) => _tag === 'RunPaused')).toMatchObject({
    reason: 'UsageLimitReached',
  })

  expect(paused).toEqual(['one'])
  expect(edited.outcome).toBe('Changed')
  expect(runs[1]).toBe(runs[0])
  expect(runs[2]).not.toBe(runs[0])

  expect(
    events.flatMap((event) => (event._tag === 'InputAccepted' ? [String(event.inputId)] : [])),
  ).toEqual(['start', 'edit'])
})
