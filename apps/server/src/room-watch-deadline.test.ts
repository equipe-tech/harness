import { expect, test } from 'bun:test'

import { savePost } from '@harness/agent-loop/room-posts'
import { RunId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import { RoomPostId } from '@harness/contracts/room'
import { Clock, Deferred, Effect } from 'effect'
import { TestClock } from 'effect/testing'

import { deliveryRoom, timed } from './room-delivery.fixture.ts'
import { pollUntil } from './scenario.test-utils.ts'
import { makeThreadWatches } from './thread-watches.ts'

const listening = Effect.fnUntraced(function* (timeout: number) {
  const room = yield* deliveryRoom
  const { target, project, database, store } = room
  const runId = RunId.make('listen')
  const settled = yield* Deferred.make<ThreadId>()
  const clock = yield* TestClock.testClockWith(Effect.succeed)
  let offset = 0

  const watches = yield* makeThreadWatches(database, () => Effect.never, {
    changed: () => undefined,
    settled: (thread) => Deferred.doneUnsafe(settled, Effect.succeed(thread)),
    verify: () => Effect.void,
  })

  const { id } = yield* watches.service
    .start(
      { action: 'start', kind: 'room', until: 'post', timeout },
      { runId, threadId: target, workingDirectory: project, toolCallId: ToolCallId.make('start') },
    )
    .pipe(
      Effect.provideService(Clock.Clock, {
        ...clock,
        currentTimeMillis: Effect.map(clock.currentTimeMillis, (now) => now + offset),
      }),
    )

  yield* store.append(target, { _tag: 'RunEnded', runId })

  yield* TestClock.withLive(
    pollUntil(
      Effect.sync(() => clock.stateUnsafe().sleeps),
      (sleeps) => sleeps.length > 0,
    ),
  )

  return {
    ...room,
    watches,
    id,
    settled,
    jump: (millis: number) => {
      offset += millis
    },
  }
})

test('a room watch notices a wall clock jump past the deadline after one minute of timer time', () =>
  timed(
    Effect.gen(function* () {
      const { watches, jump, target, id, settled } = yield* listening(600)

      jump(900_000)

      yield* TestClock.adjust('1 minute')

      expect(yield* Deferred.await(settled)).toBe(target)

      expect(yield* watches.service.output(target, id)).toMatchObject({ state: 'timedOut' })
    }),
  ))

test('a deadline beaten by a post leaves no stale timer entry when another run takes back the wake', () =>
  timed(
    Effect.gen(function* () {
      const { watches, target, id, settled, sql, store, source, room } = yield* listening(10)
      const runId = RunId.make('post')

      yield* savePost(sql, {
        threadId: source,
        runId,
        post: RoomPostId.make('first'),
        text: 'First',
      })

      const forgotten = yield* Deferred.make<void>()

      const unsubscribe = watches.subscribe(() => Deferred.doneUnsafe(forgotten, Effect.void))

      yield* TestClock.adjust('10 seconds')

      yield* Deferred.await(forgotten)

      unsubscribe()

      expect(watches.list(target)).toEqual([])
      expect(yield* Deferred.isDone(settled)).toBe(false)

      yield* store.append(target, {
        _tag: 'RoomPostsRead',
        room,
        runId: RunId.make('other'),
        through: 1,
        older: 0,
        posts: [{ author: source, sequence: 1, postedAt: 0, text: 'First' }],
      })

      yield* watches.rooms.refresh

      expect(yield* Deferred.await(settled)).toBe(target)

      expect(yield* watches.service.output(target, id)).toMatchObject({ state: 'timedOut' })
    }),
  ))

test('a watch refunded halfway through expires at its original deadline', () =>
  timed(
    Effect.gen(function* () {
      const { watches, target, id, settled, sql, store, source, room } = yield* listening(10)
      const runId = RunId.make('post')

      yield* TestClock.adjust(5000)

      const { met } = yield* savePost(sql, {
        threadId: source,
        runId,
        post: RoomPostId.make('halfway'),
        text: 'Ready',
      })

      expect(met).toEqual([target])

      yield* watches.rooms.refresh

      expect(watches.list(target)).toEqual([])

      yield* store.append(target, {
        _tag: 'RoomPostsRead',
        room,
        runId,
        through: 1,
        older: 0,
        posts: [{ author: source, sequence: 1, postedAt: 5000, text: 'Ready' }],
      })

      yield* watches.rooms.refresh

      yield* TestClock.adjust(4999)

      expect(yield* Deferred.isDone(settled)).toBe(false)

      yield* TestClock.adjust(1)

      expect(yield* Deferred.await(settled)).toBe(target)

      expect(yield* store.backgroundWaits(target)).toMatchObject([
        { id, watch: { deadline: 10_000, outcome: { result: 'timedOut', finishedAt: 10_000 } } },
      ])
    }),
  ))
