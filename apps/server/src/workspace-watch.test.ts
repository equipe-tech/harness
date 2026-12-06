import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Fiber, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import { makeThreadChanges } from './thread-changes.ts'
import { watchWorkspace } from './workspace-watch.ts'

const thread: ThreadSummary = {
  id: ThreadId.make('listed-thread'),
  project: '/work',
  projectName: 'work',
  title: 'Listed thread',
  provider: 'Codex',
  status: 'Idle',
  lastActivityAt: null,
}

const anotherThread = ThreadId.make('other-thread')

const fixture = (preview = false) => {
  const changes = makeThreadChanges()
  let status = thread.status
  let reads = 0

  const readWorkspace = () =>
    Effect.sync(() => {
      reads++

      return { threads: [{ ...thread, status }], preview }
    })

  return {
    changes,
    watch: watchWorkspace({ readWorkspace }, changes),
    reads: () => reads,
    save: (next: ThreadSummary['status']) => {
      status = next
    },
  }
}

const runTimed = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.scoped, Effect.provide(TestClock.layer()), Effect.timeout('30 seconds'))

test('sends the current list first and refreshes on any durable hint but not on text', async () => {
  const result = await Effect.gen(function* () {
    const workspace = fixture()
    const pull = yield* Stream.toPull(workspace.watch)
    const first = yield* pull
    const next = yield* Effect.forkChild(pull, { startImmediately: true })

    workspace.save('Running')

    workspace.changes.publish(anotherThread, 'Text')

    yield* TestClock.adjust('250 millis')

    const afterText = { reads: workspace.reads(), value: next.pollUnsafe() }

    workspace.changes.publish(anotherThread, 'Durable')

    return { first, afterText, afterDurable: yield* Fiber.join(next) }
  }).pipe(runTimed, Effect.runPromise)

  expect(result).toEqual({
    first: [{ threads: [thread], preview: false }],
    afterText: { reads: 1, value: undefined },
    afterDurable: [{ threads: [{ ...thread, status: 'Running' }], preview: false }],
  })
})

test('refreshes a list when a durable hint arrives during its first read', async () => {
  const result = await Effect.gen(function* () {
    const changes = makeThreadChanges()
    const captured = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    let status = thread.status

    const watch = watchWorkspace(
      {
        readWorkspace: () =>
          Effect.gen(function* () {
            const snapshot = { threads: [{ ...thread, status }], preview: false }

            yield* Deferred.succeed(captured, undefined)

            yield* Deferred.await(release)

            return snapshot
          }),
      },
      changes,
    )

    const pull = yield* Stream.toPull(watch)
    const first = yield* Effect.forkChild(pull, { startImmediately: true })

    yield* Deferred.await(captured)

    status = 'Done'

    changes.publish(anotherThread, 'Durable')

    yield* Deferred.succeed(release, undefined)

    const initial = yield* Fiber.join(first)
    const next = yield* Effect.forkChild(pull, { startImmediately: true })

    yield* TestClock.adjust('250 millis')

    const updated = next.pollUnsafe()

    return { initial, next: updated === undefined ? undefined : yield* updated }
  }).pipe(runTimed, Effect.runPromise)

  expect(result).toEqual({
    initial: [{ threads: [thread], preview: false }],
    next: [{ threads: [{ ...thread, status: 'Done' }], preview: false }],
  })
})

test('checks at the five-second tick without sending an unchanged list', async () => {
  const result = await Effect.gen(function* () {
    const workspace = fixture()
    const pull = yield* Stream.toPull(workspace.watch)

    yield* pull

    const next = yield* Effect.forkChild(pull, { startImmediately: true })

    yield* TestClock.adjust('4999 millis')

    const beforeTick = workspace.reads()

    yield* TestClock.adjust('1 millis')

    const unchanged = { reads: workspace.reads(), value: next.pollUnsafe() }

    workspace.save('Done')

    yield* TestClock.adjust('5 seconds')

    return { beforeTick, unchanged, changed: yield* Fiber.join(next) }
  }).pipe(runTimed, Effect.runPromise)

  expect(result).toEqual({
    beforeTick: 1,
    unchanged: { reads: 2, value: undefined },
    changed: [{ threads: [{ ...thread, status: 'Done' }], preview: false }],
  })
})

test('spaces reads and coalesces durable hints while the watcher is not reading', async () => {
  const result = await Effect.gen(function* () {
    const workspace = fixture()
    const pull = yield* Stream.toPull(workspace.watch)

    yield* pull

    workspace.save('Running')

    for (let index = 0; index < 1000; index++) {
      workspace.changes.publish(anotherThread, 'Durable')
    }

    const next = yield* Effect.forkChild(pull, { startImmediately: true })

    yield* TestClock.adjust('249 millis')

    const beforePace = { reads: workspace.reads(), value: next.pollUnsafe() }

    workspace.save('Done')

    workspace.changes.publish(thread.id, 'Durable')

    yield* TestClock.adjust('1 millis')

    const updated = yield* Fiber.join(next)
    const extra = yield* Effect.forkChild(pull, { startImmediately: true })

    yield* TestClock.adjust('250 millis')

    return { beforePace, updated, extra: { reads: workspace.reads(), value: extra.pollUnsafe() } }
  }).pipe(runTimed, Effect.runPromise)

  expect(result).toEqual({
    beforePace: { reads: 1, value: undefined },
    updated: [{ threads: [{ ...thread, status: 'Done' }], preview: false }],
    extra: { reads: 2, value: undefined },
  })
})

test('sends the preview list once without reading it again', async () => {
  const result = await Effect.gen(function* () {
    const workspace = fixture(true)
    const pull = yield* Stream.toPull(workspace.watch)
    const first = yield* pull
    const next = yield* Effect.forkChild(pull, { startImmediately: true })

    workspace.save('Done')

    workspace.changes.publish(thread.id, 'Durable')

    yield* TestClock.adjust('10 seconds')

    return { first, reads: workspace.reads(), next: next.pollUnsafe() }
  }).pipe(runTimed, Effect.runPromise)

  expect(result).toEqual({
    first: [{ threads: [thread], preview: true }],
    reads: 1,
    next: undefined,
  })
})
