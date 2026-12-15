import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { Query } from 'effect/ui'

import { threadDetail } from '../app-scene.test-utils.ts'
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

test('keeps at most twelve conversations in the session and expires them after thirty minutes', async () => {
  await Effect.gen(function* () {
    const recent = yield* RecentThreads

    for (let index = 1; index <= 13; index++) {
      yield* recent.retain(conversation(String(index)))
    }

    expect(yield* lookup('1', 1)).toBeNull()
    expect((yield* lookup('2', 2))?.id).toBe(ThreadId.make('2'))
    expect((yield* lookup('13', 3))?.id).toBe(ThreadId.make('13'))

    yield* TestClock.adjust('30 minutes')

    expect(yield* lookup('13', 4)).toBeNull()
  }).pipe(Effect.provide(session), Effect.provide(TestClock.layer()), Effect.runPromise)
})

test('hovering cannot evict a visited conversation and opening promotes the prepared snapshot', async () => {
  await Effect.gen(function* () {
    const recent = yield* RecentThreads

    yield* recent.retain(conversation('visited'))

    for (let index = 1; index <= 12; index++) {
      yield* recent.prepare(conversation(String(index)))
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

    expect((yield* lookup('private', 1))?.title).toBe('Conversation')

    expect((yield* Effect.flip(WatchWorkspace.get({}))).reason).toBe('Unauthorized')

    expect(yield* lookup('private', 2)).toBeNull()

    yield* recent.retain(detail)

    expect(yield* lookup('private', 3)).toBeNull()
  }).pipe(Effect.provide(Layer.merge(session, refusal)), Effect.runPromise)
})

test('ending browser access blocks retained lookups and pending writes before teardown', async () => {
  const lifetime = new AbortController()

  await Effect.gen(function* () {
    const recent = yield* RecentThreads
    const write = recent.retain(conversation('private'))

    yield* write

    expect((yield* lookup('private', 1))?.title).toBe('Conversation')

    lifetime.abort()

    expect(yield* lookup('private', 2)).toBeNull()

    yield* write

    expect(yield* lookup('private', 3)).toBeNull()
  }).pipe(
    Effect.provide(session),
    Effect.provideService(BrowserAccessSignal, lifetime.signal),
    Effect.runPromise,
  )
})
