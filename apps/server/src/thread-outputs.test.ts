import { expect, test } from 'bun:test'

import { InputId, ResponseId, RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { ThreadOutput } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Fiber, Stream } from 'effect'

import { makeThreadOutputs } from './thread-outputs.ts'

const id = ThreadId.make('thread')
const runId = RunId.make('run')
const responseId = ResponseId.make('response')

const accepted = (sequence: number): ThreadEvent => ({
  _tag: 'InputAccepted',
  inputId: InputId.make(`input-${sequence}`),
  runId,
  sequence,
  recordedAt: null,
})

const text = (sequence: number, value: string): ThreadEvent => ({
  _tag: 'ItemCompleted',
  runId,
  responseId,
  item: { _tag: 'AssistantText', text: value },
  sequence,
  recordedAt: null,
})

const ended = (sequence: number): ThreadEvent => ({
  _tag: 'RunEnded',
  runId,
  sequence,
  recordedAt: null,
})

const label = (output: ThreadOutput) =>
  output._tag === 'TextDelta' ? output.text : output.event.sequence

const scenario = (after: number) => {
  const outputs = makeThreadOutputs()
  const saved: Array<ThreadEvent> = []
  let running = true

  const commit = (event: ThreadEvent) => {
    saved.push(event)

    outputs.observe({ _tag: 'EventAppended', threadId: id, event })
  }

  const follow = (
    events: Effect.Effect<ReadonlyArray<ThreadEvent>> = Effect.sync(() => [...saved]),
  ) =>
    Effect.gen(function* () {
      const joined = yield* Deferred.make<void>()

      const following = yield* outputs
        .follow({
          id,
          after,
          start: Deferred.succeed(joined, undefined),
          events,
          isOwned: () => running,
        })
        .pipe(Stream.runCollect, Effect.forkChild({ startImmediately: true }))

      yield* Deferred.await(joined)

      return Effect.map(Fiber.join(following), (collected) => collected.map(label))
    })

  return {
    saved,
    commit,
    follow,
    delta: (value: string, itemIndex?: number) =>
      outputs.observe({
        _tag: 'TextDelta',
        threadId: id,
        runId,
        responseId,
        itemIndex,
        text: value,
      }),
    closeText: (itemIndex: number) =>
      outputs.observe({ _tag: 'TextClosed', threadId: id, runId, responseId, itemIndex }),
    end: () => {
      running = false

      outputs.ownershipChanged(id, false)
    },
  }
}

test('a late follower receives the uncommitted text once, after the events committed before it', async () => {
  const thread = scenario(1)

  const labels = await Effect.runPromise(
    Effect.gen(function* () {
      thread.commit(accepted(1))

      thread.commit(accepted(2))

      thread.delta('Hello ')

      thread.delta('wor')

      thread.commit(text(3, 'Hello '))

      const following = yield* thread.follow()

      thread.delta('ld')

      thread.commit(text(4, 'world'))

      thread.commit(ended(5))

      thread.end()

      return yield* following
    }),
  )

  expect(labels).toEqual([2, 3, 'wor', 'ld', 4, 5])
})

test('a late follower receives no replay while two items of the response are open', async () => {
  const thread = scenario(0)

  const labels = await Effect.runPromise(
    Effect.gen(function* () {
      thread.commit(accepted(1))

      thread.delta('First.', 0)

      thread.delta('Second.', 1)

      const following = yield* thread.follow()

      thread.closeText(1)

      thread.commit(text(2, 'Second.'))

      thread.closeText(0)

      thread.commit(text(3, 'First.'))

      thread.commit(ended(4))

      thread.end()

      return yield* following
    }),
  )

  expect(labels).toEqual([1, 2, 3, 4])
})

test('an event committed during a history read stays after the text that streamed before it', async () => {
  const thread = scenario(0)

  const labels = await Effect.runPromise(
    Effect.gen(function* () {
      const reading = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()

      thread.commit(accepted(1))

      const following = yield* thread.follow(
        Deferred.succeed(reading, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.andThen(Effect.sync(() => [...thread.saved])),
        ),
      )

      yield* Deferred.await(reading)

      thread.delta('answer')

      thread.commit(text(2, 'answer'))

      yield* Deferred.succeed(release, undefined)

      thread.commit(ended(3))

      thread.end()

      return yield* following
    }),
  )

  expect(labels).toEqual([1, 'answer', 2, 3])
})

test('an event that another writer saved fills its place between observed events', async () => {
  const thread = scenario(0)

  const labels = await Effect.runPromise(
    Effect.gen(function* () {
      const following = yield* thread.follow()

      thread.commit(accepted(1))

      thread.saved.push(accepted(2))

      thread.commit(ended(3))

      thread.end()

      return yield* following
    }),
  )

  expect(labels).toEqual([1, 2, 3])
})

test('a follower of an idle thread replays the events after its cursor and ends', async () => {
  const thread = scenario(1)

  const labels = await Effect.runPromise(
    Effect.gen(function* () {
      thread.commit(accepted(1))

      thread.commit(accepted(2))

      thread.commit(ended(3))

      thread.end()

      return yield* yield* thread.follow()
    }),
  )

  expect(labels).toEqual([2, 3])
})

const followDuringRead = (append: (thread: ReturnType<typeof scenario>) => void) => {
  const thread = scenario(0)

  return Effect.runPromise(
    Effect.gen(function* () {
      const reading = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()

      thread.commit(accepted(1))

      const following = yield* thread.follow(
        Effect.suspend(() => {
          const snapshot = [...thread.saved]

          return Deferred.succeed(reading, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as(snapshot),
          )
        }),
      )

      yield* Deferred.await(reading)

      append(thread)

      thread.end()

      yield* Deferred.succeed(release, undefined)

      return yield* following
    }),
  )
}

test('a follower reads history again when ownership changes during its read', async () => {
  const labels = await followDuringRead((thread) => thread.saved.push(ended(2)))

  expect(labels).toEqual([1, 2])
})

test('a follower fills a gap when an observed append overtakes the history snapshot', async () => {
  const labels = await followDuringRead((thread) => {
    thread.saved.push(accepted(2))

    thread.commit(ended(3))
  })

  expect(labels).toEqual([1, 2, 3])
})

test('a follower fails instead of skipping an event or rereading a stalled gap forever', async () => {
  const thread = scenario(0)

  const error = await Effect.runPromise(
    Effect.gen(function* () {
      const snapshots = [[accepted(1)], [accepted(1)]]

      const following = yield* thread.follow(
        Effect.suspend(() => {
          const snapshot = snapshots.shift()

          return snapshot ? Effect.succeed(snapshot) : Effect.die('Repeated a stalled gap read')
        }),
      )

      thread.commit(ended(3))

      thread.end()

      return yield* Effect.flip(following)
    }),
  )

  expect(error).toMatchObject({ _tag: 'WorkspaceError', reason: 'Unavailable' })
})

test('a follower that joins after execution released the thread receives no abandoned text', async () => {
  const thread = scenario(0)

  const labels = await Effect.runPromise(
    Effect.gen(function* () {
      thread.commit(accepted(1))

      thread.delta('partial')

      thread.end()

      return yield* yield* thread.follow()
    }),
  )

  expect(labels).toEqual([1])
})
