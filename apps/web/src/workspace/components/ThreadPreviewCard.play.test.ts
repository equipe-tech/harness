import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Layer, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { HtmlPlay } from 'effect/ui/html/testing'
import { Locator, TestHost } from 'effect/ui/testing'

import { threadDetail } from '../../app-scene.test-utils.ts'
import { GetThread } from '../../queries/GetThread.ts'
import { ThreadWatch, WorkspaceClient } from '../services/WorkspaceClient.ts'
import { ThreadPreviewCard } from './ThreadPreviewCard.ts'

const listed = (id: string, lifecycleSequence = 2) =>
  ({
    id: ThreadId.make(id),
    title: `Title of ${id}`,
    project: '/work',
    projectName: 'Work',
    provider: 'Codex',
    status: 'Idle',
    lastActivityAt: null,
    lifecycleSequence,
  }) as const

const answered = (id: string): ThreadDetail => ({
  ...threadDetail(listed(id)),
  sequence: 2,
  branch: 'old-branch',
  timeline: [
    { _tag: 'Message', sequence: 1, role: 'User', text: `Ask ${id}`, sentAt: null },
    { _tag: 'Message', sequence: 2, role: 'Assistant', text: `Answer ${id}`, sentAt: null },
  ],
})

const over = (id: string | null, sequence = 2) => ({
  now: null,
  target:
    id === null
      ? null
      : {
          thread: listed(id, sequence),
          badge: null,
          read: { id: ThreadId.make(id), preview: false },
        },
})

const card = Locator.className('thread-preview')
const placeholder = Locator.className('thread-preview-placeholder')

const hover = (
  play: { readonly root: { readonly setProps: (props: ReturnType<typeof over>) => void } },
  id: string | null,
  sequence?: number,
) => Effect.sync(() => play.root.setProps(over(id, sequence))).pipe(Effect.andThen(TestHost.settle))

const previews = (read: (id: ThreadId) => Effect.Effect<ThreadDetail, WorkspaceError>) => {
  const reads: Array<string> = []

  const watch = Layer.succeed(ThreadWatch, (id) => {
    reads.push(id)

    return Stream.concat(Stream.fromEffect(read(id)), Stream.never)
  })

  return {
    reads,
    platform: GetThread.layer.pipe(
      Layer.provide([watch, Layer.mock(WorkspaceClient, {})]),
      Layer.provideMerge(TestHost.layer()),
      Layer.provideMerge(TestClock.layer()),
    ),
  }
}

test('opens after the pointer rests on a row and closes when it leaves or presses', async () => {
  const { platform } = previews((id) => Effect.succeed(answered(id)))

  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(ThreadPreviewCard, over(null))

    yield* hover(play, 'first')

    yield* TestClock.adjust('799 millis')

    yield* play.expect(card).toBeAbsent()

    yield* TestClock.adjust('1 millis')

    yield* play.expect(card).toHaveText(/Ask first.*Answer first/su)

    yield* hover(play, null)

    yield* TestClock.adjust('100 millis')

    expect(play.root.model()?.open).toBe(false)

    yield* hover(play, 'first')

    yield* TestClock.adjust('1 second')

    expect(play.root.model()?.open).toBe(true)

    play.root.send({ _tag: 'MovedOnRow', id: ThreadId.make('first'), place: 'Controls' })

    yield* TestHost.settle

    yield* TestClock.adjust('5 seconds')

    expect(play.root.model()?.open).toBe(false)

    play.root.send({ _tag: 'MovedOnRow', id: ThreadId.make('first'), place: 'Row' })

    yield* TestHost.settle

    yield* TestClock.adjust('1 second')

    expect(play.root.model()?.open).toBe(true)

    play.root.send({ _tag: 'PressedPointer' })

    play.root.send({ _tag: 'Dismissed' })

    play.root.send({ _tag: 'MovedPointer' })

    yield* TestHost.settle

    yield* TestClock.adjust('5 seconds')

    expect(play.root.model()?.open).toBe(false)
  }).pipe(Effect.scoped, Effect.provide(platform), Effect.runPromise)
})

test('returning before the same row closes keeps its card compact', async () => {
  const { platform } = previews((id) => Effect.succeed(answered(id)))

  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(ThreadPreviewCard, over(null))

    yield* hover(play, 'first')

    yield* TestClock.adjust('800 millis')

    yield* play.expect(card).toHaveAttribute('data-reserved', false)

    yield* hover(play, null)

    yield* TestClock.adjust('50 millis')

    yield* hover(play, 'first')

    yield* play.expect(card).toHaveText(/^(?!.*old-branch).*Answer first/su)

    yield* play.expect(card).toHaveAttribute('data-reserved', false)

    yield* TestClock.adjust('120 millis')

    yield* play.expect(card).toHaveText(/Answer first.*old-branch/su)

    yield* play.expect(card).toHaveAttribute('data-reserved', false)
  }).pipe(Effect.scoped, Effect.provide(platform), Effect.runPromise)
})

test('moves to the next row at once and never shows the late reply of the previous one', async () => {
  const late = Deferred.makeUnsafe<ThreadDetail>()

  const { platform } = previews((id) =>
    id === 'slow' ? Deferred.await(late) : Effect.succeed(answered(id)),
  )

  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(ThreadPreviewCard, over(null))

    yield* hover(play, 'slow')

    yield* TestClock.adjust('800 millis')

    yield* play.expect(placeholder).toExist()

    yield* hover(play, 'next')

    yield* TestClock.adjust('1 millis')

    expect(play.root.model()?.shown?.thread.title).toBe('Title of next')

    yield* play.expect(placeholder).toExist()

    yield* TestClock.adjust('120 millis')

    yield* play.expect(card).toHaveText(/Ask next.*Answer next/su)

    yield* Deferred.succeed(late, answered('slow'))

    play.root.send({
      _tag: 'ReceivedExcerpt',
      id: ThreadId.make('slow'),
      excerpt: { prompt: 'Ask slow', answer: 'Answer slow', question: null, branch: null },
    })

    yield* TestHost.settle

    yield* play.expect(card).toHaveText(/Ask next.*Answer next/su)
  }).pipe(Effect.scoped, Effect.provide(platform), Effect.runPromise)
})

test('a row hovered again shows matching words until the new read fails and removes them', async () => {
  const second = Deferred.makeUnsafe<ThreadDetail, WorkspaceError>()
  let hovers = 0

  const { platform } = previews((id) => {
    hovers += 1

    return hovers === 1 ? Effect.succeed(answered(id)) : Deferred.await(second)
  })

  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(ThreadPreviewCard, over(null))

    yield* hover(play, 'first')

    yield* TestClock.adjust('1 second')

    yield* play.expect(card).toHaveText(/Answer first/u)

    yield* hover(play, null)

    yield* TestClock.adjust('1 second')

    yield* hover(play, 'first')

    yield* TestClock.adjust('1 second')

    yield* play.expect(card).toHaveText(/Answer first/u)

    yield* Deferred.fail(second, new WorkspaceError({ reason: 'NotFound' }))

    yield* TestHost.settle

    yield* play.expect(placeholder).toBeAbsent()

    yield* play.expect(card).toHaveText(/^Title of first(?!.*Answer)/su)

    yield* hover(play, 'other')

    yield* TestClock.adjust('1 millis')

    yield* hover(play, 'first')

    yield* TestClock.adjust('1 millis')

    yield* play.expect(placeholder).toExist()
  }).pipe(Effect.scoped, Effect.provide(platform), Effect.runPromise)
})

test('reuses matching words without a branch and reserves the same space for the live reply', async () => {
  const reread = Deferred.makeUnsafe<ThreadDetail>()
  let first = true

  const { platform, reads } = previews((id) => {
    if (id !== 'first') {
      return Effect.succeed(answered(id))
    }

    if (!first) {
      return Deferred.await(reread)
    }

    first = false

    return Effect.succeed(answered(id))
  })

  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(ThreadPreviewCard, over(null))

    yield* hover(play, 'first')

    yield* TestClock.adjust('800 millis')

    yield* play.expect(card).toHaveText(/Answer first.*old-branch/su)

    yield* hover(play, 'next')

    yield* TestClock.adjust('120 millis')

    yield* hover(play, 'first')

    yield* TestClock.adjust('1 millis')

    yield* play.expect(card).toHaveText(/^(?!.*old-branch).*Ask first.*Answer first/su)

    yield* play.expect(card).toHaveAttribute('data-reserved', '')

    yield* play.expect(placeholder).toBeAbsent()

    expect(reads).toEqual(['first', 'next'])

    yield* TestClock.adjust('120 millis')

    yield* Deferred.succeed(reread, { ...answered('first'), branch: 'current-branch' })

    yield* TestHost.settle

    expect(reads).toEqual(['first', 'next', 'first'])

    yield* play.expect(card).toHaveText(/Answer first.*current-branch/su)

    yield* play.expect(card).toHaveAttribute('data-reserved', '')
  }).pipe(Effect.scoped, Effect.provide(platform), Effect.runPromise)
})

test('an advanced summary hides cached words while an older detail is still in flight', async () => {
  const reread = Deferred.makeUnsafe<ThreadDetail>()
  let reads = 0

  const { platform } = previews((id) =>
    id !== 'first' || ++reads === 1 ? Effect.succeed(answered(id)) : Deferred.await(reread),
  )

  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(ThreadPreviewCard, over(null))

    yield* hover(play, 'first')

    yield* TestClock.adjust('800 millis')

    yield* hover(play, 'next')

    yield* TestClock.adjust('120 millis')

    yield* hover(play, 'first')

    yield* TestClock.adjust('1 millis')

    yield* play.expect(card).toHaveText(/Answer first/u)

    yield* hover(play, 'first', 3)

    yield* play.expect(placeholder).toExist()

    yield* TestClock.adjust('120 millis')

    yield* Deferred.succeed(reread, answered('first'))

    yield* TestHost.settle

    yield* play.expect(card).toHaveText(/Answer first/u)

    yield* hover(play, 'next')

    yield* TestClock.adjust('120 millis')

    yield* hover(play, 'first', 3)

    yield* TestClock.adjust('1 millis')

    yield* play.expect(placeholder).toExist()

    yield* play.expect(card).toHaveText(/^(?!.*Answer first)/su)
  }).pipe(Effect.scoped, Effect.provide(platform), Effect.runPromise)
})

test('a detail can be reused after the summary catches up to its sequence', async () => {
  const { platform, reads } = previews((id) => Effect.succeed(answered(id)))

  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(ThreadPreviewCard, over(null))

    yield* hover(play, 'first', 1)

    yield* TestClock.adjust('800 millis')

    yield* play.expect(card).toHaveText(/Answer first.*old-branch/su)

    yield* hover(play, 'next')

    yield* TestClock.adjust('120 millis')

    yield* hover(play, 'first', 2)

    yield* TestClock.adjust('1 millis')

    yield* play.expect(card).toHaveText(/^(?!.*old-branch).*Answer first/su)

    expect(reads).toEqual(['first', 'next'])
  }).pipe(Effect.scoped, Effect.provide(platform), Effect.runPromise)
})

test('closes when its read ends, so an open card never shows an answer that it stopped following', async () => {
  const { platform, reads } = previews((id) => Effect.succeed(answered(id)))

  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(ThreadPreviewCard, over(null))

    yield* hover(play, 'first')

    yield* TestClock.adjust('14 seconds')

    yield* play.expect(card).toHaveText(/Answer first/u)

    yield* TestClock.adjust('30 seconds')

    yield* play.expect(card).toBeAbsent()

    expect(reads).toEqual(['first'])

    play.root.send({ _tag: 'MovedPointer' })

    yield* TestHost.settle

    yield* TestClock.adjust('1 second')

    yield* play.expect(card).toHaveText(/Answer first/u)

    expect(reads).toEqual(['first', 'first'])
  }).pipe(Effect.scoped, Effect.provide(platform), Effect.runPromise)
})

test('reads only the row where a sweep with an open card ends', async () => {
  const { platform, reads } = previews((id) => Effect.succeed(answered(id)))

  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(ThreadPreviewCard, over(null))

    yield* hover(play, 'first')

    yield* TestClock.adjust('1 second')

    for (let row = 1; row <= 50; row += 1) {
      yield* hover(play, `row ${row}`)

      yield* TestClock.adjust('50 millis')
    }

    yield* TestClock.adjust('1 second')

    expect(reads).toEqual(['first', 'row 50'])

    yield* play.expect(card).toHaveText(/Answer row 50/u)
  }).pipe(Effect.scoped, Effect.provide(platform), Effect.runPromise)
})
