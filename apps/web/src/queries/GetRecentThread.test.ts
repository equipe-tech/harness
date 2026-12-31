import { expect, test } from 'bun:test'

import { RunId, ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Fiber, Layer, Stream } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { TestClock } from 'effect/testing'
import { Query } from 'effect/ui'

import { threadDetail } from '../app-scene.test-utils.ts'
import { OpeningThread } from '../workspace/services/thread-frames.ts'
import { WorkspaceWatch } from '../workspace/services/WorkspaceClient.ts'
import { BrowserAccessSignal, GetRecentThread, RecentThreads } from './GetRecentThread.ts'
import { WatchWorkspace } from './WatchWorkspace.ts'

const session = GetRecentThread.layer.pipe(
  Layer.provideMerge(RecentThreads.layer),
  Layer.merge(Query.layer()),
)

const conversation = (name: string) =>
  threadDetail({
    id: ThreadId.make(name),
    provider: 'Codex',
    status: 'Idle',
    project: '/work',
    projectName: 'work',
    title: 'Conversation',
    lastActivityAt: null,
  })

const lookup = (name: string, navigation: number) =>
  GetRecentThread.get({ id: ThreadId.make(name), navigation })

const words = { prompt: 'Last prompt', answer: 'Last answer' }
const excerpt = { ...words, branch: 'not retained', question: 'not retained' }

test('hovering cannot evict a visited conversation and opening promotes the prepared snapshot', async () => {
  await Effect.gen(function* () {
    const recent = yield* RecentThreads

    yield* recent.retain(conversation('visited'))

    for (let index = 1; index <= 12; index++) {
      const hovered = conversation(String(index))

      yield* recent.prepare(hovered)

      yield* recent.rememberExcerpt(hovered, excerpt)
    }

    expect((yield* lookup('visited', 1))?.id).toBe(ThreadId.make('visited'))
    expect(yield* lookup('11', 2)).toBeNull()
    expect((yield* lookup('12', 3))?.id).toBe(ThreadId.make('12'))

    yield* recent.prepare(conversation('next'))

    expect((yield* lookup('12', 4))?.id).toBe(ThreadId.make('12'))

    yield* recent.close

    expect(yield* lookup('next', 5)).toBeNull()
  }).pipe(Effect.provide(session), Effect.runPromise)
})

test('a refused workspace watch clears retained detail and rejects late frames', async () => {
  const refusal = WatchWorkspace.layer.pipe(
    Layer.provide(
      Layer.succeed(WorkspaceWatch, Stream.fail(new WorkspaceError({ reason: 'Unauthorized' }))),
    ),
  )

  await Effect.gen(function* () {
    const recent = yield* RecentThreads
    const detail = conversation('private')

    yield* recent.retain(detail)

    yield* recent.rememberExcerpt(detail, excerpt)

    expect((yield* lookup('private', 1))?.title).toBe('Conversation')
    expect(yield* recent.getExcerpt(detail.id, 0)).toEqual({ sequence: 0, words })

    expect((yield* Effect.flip(WatchWorkspace.get({}))).reason).toBe('Unauthorized')

    expect(yield* lookup('private', 2)).toBeNull()

    yield* recent.retain(detail)

    yield* recent.rememberExcerpt(detail, excerpt)

    expect(yield* lookup('private', 3)).toBeNull()
    expect(yield* recent.getExcerpt(detail.id, 0)).toBeNull()
  }).pipe(Effect.provide(Layer.merge(session, refusal)), Effect.runPromise)
})

test('ending browser access blocks retained lookups and pending writes before teardown', async () => {
  const lifetime = new AbortController()

  await Effect.gen(function* () {
    const recent = yield* RecentThreads
    const detail = conversation('private')
    const write = recent.retain(detail)
    const writeExcerpt = recent.rememberExcerpt(detail, excerpt)

    yield* write

    yield* writeExcerpt

    expect((yield* lookup('private', 1))?.title).toBe('Conversation')
    expect(yield* recent.getExcerpt(detail.id, 0)).toEqual({ sequence: 0, words })

    lifetime.abort()

    expect(yield* lookup('private', 2)).toBeNull()
    expect(yield* recent.getExcerpt(detail.id, 0)).toBeNull()

    yield* write

    yield* writeExcerpt

    expect(yield* lookup('private', 3)).toBeNull()
    expect(yield* recent.getExcerpt(detail.id, 0)).toBeNull()
  }).pipe(
    Effect.provide(session),
    Effect.provideService(BrowserAccessSignal, lifetime.signal),
    Effect.runPromise,
  )
})

test.each([
  ['an active run', { runId: RunId.make('working') }],
  ['uncommitted text', { streaming: 'Not persisted' }],
] as const)('retains no words after a detail with %s arrives', async (_, unsettled) => {
  await Effect.gen(function* () {
    const recent = yield* RecentThreads
    const detail = { ...conversation('settled'), sequence: 7 }

    yield* recent.rememberExcerpt(detail, excerpt)

    expect(yield* recent.getExcerpt(detail.id, 7)).toEqual({ sequence: 7, words })

    yield* recent.rememberExcerpt({ ...detail, ...unsettled }, excerpt)

    expect(yield* recent.getExcerpt(detail.id, 7)).toBeNull()
  }).pipe(Effect.provide(session), Effect.runPromise)
})

test('looks up only the detail sequence and drops words on forget and expiry', async () => {
  await Effect.gen(function* () {
    const recent = yield* RecentThreads
    const detail = { ...conversation('settled'), sequence: 7 }

    yield* recent.rememberExcerpt(detail, excerpt)

    expect(yield* recent.getExcerpt(detail.id, undefined)).toBeNull()
    expect(yield* recent.getExcerpt(detail.id, 6)).toBeNull()
    expect(yield* recent.getExcerpt(detail.id, 8)).toBeNull()
    expect(yield* recent.getExcerpt(detail.id, 7)).toEqual({ sequence: 7, words })

    yield* recent.forget(detail.id)

    expect(yield* recent.getExcerpt(detail.id, 7)).toBeNull()

    yield* recent.rememberExcerpt(detail, excerpt)

    yield* TestClock.adjust('1 minute')

    expect(yield* recent.getExcerpt(detail.id, 7)).toBeNull()
  }).pipe(Effect.provide(Layer.merge(session, TestClock.layer())), Effect.runPromise)
})

test('a workspace reconnect drops earlier words even when the summary keeps its sequence', async () => {
  const resume = Deferred.makeUnsafe<void>()
  const detail = { ...conversation('settled'), sequence: 7, lifecycleSequence: 7 }
  const workspace = { preview: false, threads: [detail] }

  const watch = WatchWorkspace.layer.pipe(
    Layer.provide(
      Layer.succeed(
        WorkspaceWatch,
        Stream.succeed({ ...workspace, reconnecting: true as const }).pipe(
          Stream.concat(Stream.fromEffect(Effect.as(Deferred.await(resume), workspace))),
        ),
      ),
    ),
  )

  await Effect.gen(function* () {
    const recent = yield* RecentThreads

    yield* recent.rememberExcerpt(detail, excerpt)

    expect(yield* recent.getExcerpt(detail.id, 7)).toEqual({ sequence: 7, words })

    const pull = yield* Stream.toPull(
      WatchWorkspace.changes({}).pipe(
        Stream.filter(AsyncResult.isSuccess),
        Stream.map(({ value }) => value),
      ),
    )

    expect(yield* pull).toMatchObject([{ reconnecting: true }])

    yield* recent.rememberExcerpt(detail, { prompt: 'Late prompt', answer: 'Late answer' })

    expect(yield* recent.getExcerpt(detail.id, 7)).toBeNull()

    yield* Deferred.succeed(resume, undefined)

    expect(yield* pull).toMatchObject([{ threads: [{ lifecycleSequence: 7 }] }])
    expect(yield* recent.getExcerpt(detail.id, 7)).toBeNull()
  }).pipe(Effect.scoped, Effect.provide(Layer.merge(session, watch)), Effect.runPromise)
})

test('preview mode clears cached words and does not accept words from a late read', async () => {
  const preview = WatchWorkspace.layer.pipe(
    Layer.provide(Layer.succeed(WorkspaceWatch, Stream.succeed({ preview: true, threads: [] }))),
  )

  await Effect.gen(function* () {
    const recent = yield* RecentThreads
    const detail = { ...conversation('settled'), sequence: 7 }

    yield* recent.rememberExcerpt(detail, excerpt)

    expect(yield* recent.getExcerpt(detail.id, 7)).toEqual({ sequence: 7, words })
    expect((yield* WatchWorkspace.get({})).preview).toBe(true)
    expect(yield* recent.getExcerpt(detail.id, 7)).toBeNull()

    yield* recent.rememberExcerpt(detail, excerpt)

    yield* recent.observeWorkspace(false, false)

    expect(yield* recent.getExcerpt(detail.id, 7)).toBeNull()
  }).pipe(Effect.provide(Layer.merge(session, preview)), Effect.runPromise)
})

test('the early view of a thread belongs to its own watch and ignores the other threads', async () => {
  await Effect.gen(function* () {
    const recent = yield* RecentThreads
    const selected = conversation('selected')
    const titles: Array<string | undefined> = []

    const opened = (name: string, title: string, end: Deferred.Deferred<void>) =>
      recent.trackOpening(
        ThreadId.make(name),
        Stream.fromEffect(
          Effect.gen(function* () {
            const open = yield* OpeningThread

            yield* open({ ...conversation(name), title })

            yield* Deferred.await(end)
          }),
        ),
      )

    const start = (name: string, title: string) =>
      Effect.gen(function* () {
        const end = yield* Deferred.make<void>()

        const fiber = yield* Effect.forkChild(Stream.runDrain(opened(name, title, end)), {
          startImmediately: true,
        })

        return { end, fiber }
      })

    yield* recent.opening(selected.id).pipe(
      Stream.runForEach((thread) => Effect.sync(() => titles.push(thread?.title))),
      Effect.forkChild({ startImmediately: true }),
    )

    const first = yield* start('selected', 'First watch')

    yield* TestClock.adjust('200 millis')

    yield* start('hovered', 'Another thread')

    yield* TestClock.adjust('100 millis')

    expect(titles).toEqual(['First watch'])

    const second = yield* start('selected', 'Second watch')

    yield* Fiber.interrupt(first.fiber)

    yield* TestClock.adjust('300 millis')

    expect(titles).toEqual(['First watch', 'Second watch'])

    yield* Fiber.interrupt(second.fiber)

    yield* TestClock.adjust('300 millis')

    expect(titles).toEqual(['First watch', 'Second watch', undefined])

    const complete = yield* start('selected', 'Third watch')

    yield* Deferred.succeed(complete.end, undefined)

    yield* TestClock.adjust('300 millis')

    expect(titles).toEqual(['First watch', 'Second watch', undefined])
  }).pipe(Effect.scoped, Effect.provide(Layer.merge(session, TestClock.layer())), Effect.runPromise)
})
