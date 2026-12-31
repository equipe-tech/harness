import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Queue, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { Component, Query } from 'effect/ui'
import { HtmlPlay } from 'effect/ui/html/testing'
import { Locator, TestHost } from 'effect/ui/testing'

import { threadDetail, threadSummary } from '../../app-scene.test-utils.ts'
import { RecentThreads } from '../../queries/GetRecentThread.ts'
import { GetThread } from '../../queries/GetThread.ts'
import { interruptibleWatch, workspaceProtocol } from '../../workspace-rpc.test-utils.ts'
import { WorkspaceClient, workspaceWatches } from '../services/WorkspaceClient.ts'
import { ThreadPreviewCard } from './ThreadPreviewCard.ts'

const id = ThreadId.make('preview')
const thread = threadSummary({ id, lifecycleSequence: 2 })

const answered: ThreadDetail = {
  ...threadDetail(thread),
  sequence: 2,
  branch: 'topic',
  timeline: [
    { _tag: 'Message', sequence: 1, role: 'User', text: 'Saved prompt', sentAt: null },
    { _tag: 'Message', sequence: 2, role: 'Assistant', text: 'Saved answer', sentAt: null },
  ],
}

const args = (generation: number) => ({ id, preview: false, generation })
const target = (generation: number) => ({ thread, badge: null, read: args(generation) })
const card = Locator.className('thread-preview')
const placeholder = Locator.className('thread-preview-placeholder')

const playback = Effect.gen(function* () {
  const attempts = yield* Queue.unbounded<Queue.Queue<ThreadDetail | null>>()

  const protocol = workspaceProtocol(Stream.never, () =>
    Stream.unwrap(
      Effect.gen(function* () {
        const frames = yield* Queue.unbounded<ThreadDetail | null>()

        yield* Queue.offer(attempts, frames)

        return interruptibleWatch(frames)
      }),
    ),
  )

  const platform = GetThread.layer.pipe(
    Layer.provide([
      workspaceWatches(protocol, { token: () => undefined, lock: () => undefined }),
      Layer.mock(WorkspaceClient, {}),
    ]),
    Layer.provideMerge(Query.layer()),
  )

  return { platform, attempt: Queue.take(attempts) }
})

const mount = Effect.fnUntraced(function* (shareQuery = false) {
  const cache = yield* Query.Cache

  const card = shareQuery
    ? ThreadPreviewCard.pipe(Component.provide(Layer.succeed(Query.Cache, cache)))
    : ThreadPreviewCard

  const play = yield* HtmlPlay.make(card, { target: null, now: null })

  const hover = (generation: number | null) =>
    Effect.sync(() =>
      play.root.setProps({ now: null, target: generation === null ? null : target(generation) }),
    ).pipe(Effect.andThen(TestHost.settle))

  return { play, hover }
})

test('a failed transport attempt drops cached words before the watch retries', async () => {
  await Effect.gen(function* () {
    const { platform, attempt } = yield* playback

    yield* Effect.gen(function* () {
      const { play, hover } = yield* mount()
      const recent = yield* RecentThreads

      yield* hover(1)

      yield* TestClock.adjust('120 millis')

      yield* Queue.offer(yield* attempt, answered)

      yield* TestClock.adjust('680 millis')

      yield* play.expect(card).toHaveText(/Saved answer.*topic/su)

      yield* hover(null)

      yield* TestClock.adjust('100 millis')

      yield* hover(1)

      yield* TestClock.adjust('800 millis')

      yield* play.expect(card).toHaveText(/^(?!.*topic).*Saved answer/su)

      yield* Queue.offer(yield* attempt, null)

      yield* TestHost.settle

      yield* play.expect(placeholder).toExist()

      expect(yield* recent.getExcerpt(id, 2)).toBeNull()

      yield* TestClock.adjust('400 millis')

      const live = yield* attempt

      yield* Queue.offer(live, answered)

      yield* TestHost.settle

      yield* play.expect(card).toHaveText(/Saved answer.*topic/su)

      yield* Queue.offer(live, null)

      yield* TestHost.settle

      yield* play.expect(card).toHaveText(/Saved answer.*topic/su)

      expect(yield* recent.getExcerpt(id, 2)).toBeNull()

      yield* TestClock.adjust('400 millis')

      const recovered = yield* attempt

      yield* Queue.offer(recovered, { ...answered, branch: 'restored-branch' })

      yield* TestHost.settle

      yield* play.expect(card).toHaveText(/Saved answer.*restored-branch/su)

      yield* Queue.offer(recovered, null)

      yield* TestHost.settle

      yield* play.expect(card).toHaveText(/Saved answer.*restored-branch/su)

      expect(yield* recent.getExcerpt(id, 2)).toBeNull()
    }).pipe(Effect.provide(platform))
  }).pipe(
    Effect.provide([TestHost.layer(), TestClock.layer()]),
    Effect.scoped,
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
})

test("a late failure in an older watch does not clear a newer watch's words", async () => {
  await Effect.gen(function* () {
    const { platform, attempt } = yield* playback

    yield* Effect.gen(function* () {
      yield* GetThread.changes(args(1)).pipe(
        Stream.runDrain,
        Effect.forkChild({ startImmediately: true }),
      )

      const old = yield* attempt
      const { play, hover } = yield* mount()
      const recent = yield* RecentThreads

      yield* hover(2)

      yield* TestClock.adjust('120 millis')

      yield* Queue.offer(yield* attempt, answered)

      yield* TestClock.adjust('680 millis')

      yield* play.expect(card).toHaveText(/Saved answer.*topic/su)

      yield* hover(null)

      yield* TestClock.adjust('100 millis')

      yield* hover(2)

      yield* TestClock.adjust('800 millis')

      yield* play.expect(card).toHaveText(/^(?!.*topic).*Saved answer/su)

      yield* attempt

      yield* Queue.offer(old, null)

      yield* TestClock.adjust('400 millis')

      yield* attempt

      yield* play.expect(card).toHaveText(/^(?!.*topic).*Saved answer/su)

      expect(yield* recent.getExcerpt(id, 2)).toEqual({
        sequence: 2,
        words: { prompt: 'Saved prompt', answer: 'Saved answer' },
      })
    }).pipe(Effect.provide(platform))
  }).pipe(
    Effect.provide([TestHost.layer(), TestClock.layer()]),
    Effect.scoped,
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
})

test('a watch refetch does not show the branch of the held result as a live reply', async () => {
  await Effect.gen(function* () {
    const { platform, attempt } = yield* playback

    yield* Effect.gen(function* () {
      yield* GetThread.changes(args(1)).pipe(
        Stream.runDrain,
        Effect.forkChild({ startImmediately: true }),
      )

      yield* Queue.offer(yield* attempt, answered)

      const { play, hover } = yield* mount(true)

      yield* hover(1)

      yield* TestClock.adjust('800 millis')

      yield* play.expect(card).toHaveText(/Saved answer.*topic/su)

      yield* hover(null)

      yield* TestClock.adjust('100 millis')

      yield* GetThread.invalidate(args(1))

      const replacement = yield* attempt

      yield* hover(1)

      yield* TestClock.adjust('800 millis')

      yield* play.expect(card).toHaveText(/^(?!.*topic).*Saved answer/su)

      yield* Queue.offer(replacement, { ...answered, branch: 'fresh-branch' })

      yield* TestHost.settle

      yield* play.expect(card).toHaveText(/Saved answer.*fresh-branch/su)
    }).pipe(Effect.provide(platform))
  }).pipe(
    Effect.provide([TestHost.layer(), TestClock.layer()]),
    Effect.scoped,
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
})

test('a repeat hover does not reopen with a result held by a shared watch during retry', async () => {
  await Effect.gen(function* () {
    const { platform, attempt } = yield* playback

    yield* Effect.gen(function* () {
      yield* GetThread.changes(args(1)).pipe(
        Stream.runDrain,
        Effect.forkChild({ startImmediately: true }),
      )

      const live = yield* attempt

      yield* Queue.offer(live, answered)

      const { play, hover } = yield* mount(true)

      yield* hover(1)

      yield* TestClock.adjust('800 millis')

      yield* play.expect(card).toHaveText(/Saved answer.*topic/su)

      yield* Queue.offer(live, null)

      yield* TestClock.adjust('400 millis')

      yield* attempt

      yield* play.expect(card).toHaveText(/Saved answer.*topic/su)

      yield* hover(null)

      yield* TestClock.adjust('100 millis')

      yield* hover(1)

      yield* TestClock.adjust('800 millis')

      yield* play.expect(placeholder).toExist()
    }).pipe(Effect.provide(platform))
  }).pipe(
    Effect.provide([TestHost.layer(), TestClock.layer()]),
    Effect.scoped,
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
})
