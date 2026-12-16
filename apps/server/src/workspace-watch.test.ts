import { expect, test } from 'bun:test'

import { threadDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadSummary, Workspace } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Exit, Fiber, Queue, Scope, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import { scriptedProvider } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { run, runTimed, serve, threadProject } from './scenario.test-utils.ts'
import { makeThreadChanges } from './thread-changes.ts'
import { makeWorkspaceFeed, makeWorkspaceWatch } from './workspace-watch.ts'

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

const fixture = Effect.fnUntraced(function* (preview = false) {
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
    watch: yield* makeWorkspaceWatch({ readWorkspace }, changes),
    reads: () => reads,
    save: (next: ThreadSummary['status']) => {
      status = next
    },
  }
})

test('sends the current list first and refreshes on any durable hint but not on text', async () => {
  const result = await Effect.gen(function* () {
    const workspace = yield* fixture()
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

    const watch = yield* makeWorkspaceWatch(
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

test('a resume during a legacy read waits for a paced read without repeating the same list', () =>
  Effect.gen(function* () {
    const reads = yield* Queue.unbounded<Deferred.Deferred<Workspace>>()

    const readWorkspace = () =>
      Effect.gen(function* () {
        const result = yield* Deferred.make<Workspace>()

        yield* Queue.offer(reads, result)

        return yield* Deferred.await(result)
      })

    const feed = yield* makeWorkspaceFeed({ readWorkspace }, makeThreadChanges())
    const legacy = yield* Stream.toPull(feed.watch)
    const initial = yield* Effect.forkChild(legacy, { startImmediately: true })
    const first = yield* Queue.take(reads)
    const fresh = yield* Stream.toPull(feed.fresh)
    const resumed = yield* Effect.forkChild(fresh, { startImmediately: true })
    const snapshot = { threads: [thread], preview: false }

    yield* Deferred.succeed(first, snapshot)

    expect(yield* Fiber.join(initial)).toEqual([snapshot])
    expect(yield* Queue.size(reads)).toBe(0)

    yield* TestClock.adjust('250 millis')

    const second = yield* Queue.take(reads)

    expect(resumed.pollUnsafe()).toBeUndefined()

    yield* Deferred.succeed(second, snapshot)

    expect(yield* Fiber.join(resumed)).toEqual([snapshot])

    const duplicate = yield* Effect.forkChild(legacy, { startImmediately: true })

    expect(duplicate.pollUnsafe()).toBeUndefined()
  }).pipe(runTimed, Effect.runPromise))

test('keeps a read acknowledgment while a refresh has captured Done but still shows Running', async () => {
  const result = await Effect.gen(function* () {
    const changes = makeThreadChanges()
    const captured = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    let status: ThreadSummary['status'] = 'Running'

    const readWorkspace = () =>
      Effect.gen(function* () {
        const snapshot = { threads: [{ ...thread, status }], preview: false }

        if (status === 'Done') {
          yield* Deferred.succeed(captured, undefined)

          yield* Deferred.await(release)
        }

        return snapshot
      })

    const watch = yield* makeWorkspaceWatch({ readWorkspace }, changes)
    const pull = yield* Stream.toPull(watch)

    yield* pull

    status = 'Done'

    const refresh = yield* Effect.forkChild(pull, { startImmediately: true })

    changes.publish(thread.id, 'Interactive')

    yield* Deferred.await(captured)

    status = 'Idle'

    changes.publish(thread.id, 'Read')

    yield* Deferred.succeed(release, undefined)

    const done = yield* Fiber.join(refresh)
    const next = yield* Effect.forkChild(pull, { startImmediately: true })

    yield* TestClock.adjust('1 millis')

    return { done, cleared: next.pollUnsafe() }
  }).pipe(runTimed, Effect.runPromise)

  expect(result).toEqual({
    done: [{ threads: [{ ...thread, status: 'Done' }], preview: false }],
    cleared: Exit.succeed([{ threads: [thread], preview: false }]),
  })
})

test('does not stamp an in-flight list with a later archive or suppress a coalesced Undo', async () => {
  const result = await Effect.gen(function* () {
    const changes = makeThreadChanges(7)
    const captured = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()

    const watch = yield* makeWorkspaceWatch(
      {
        readWorkspace: () =>
          Deferred.succeed(captured, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as({ threads: [thread], preview: false }),
          ),
      },
      changes,
    )

    const pull = yield* Stream.toPull(watch)
    const initial = yield* Effect.forkChild(pull, { startImmediately: true })

    yield* Deferred.await(captured)

    const archived = changes.publishArchive(thread.id)
    const undone = changes.publishArchive(thread.id)

    yield* Deferred.succeed(release, undefined)

    const [first] = yield* Fiber.join(initial)

    yield* TestClock.adjust('250 millis')

    const [next] = yield* pull

    return [first.archiveRevision, archived, undone, next.archiveRevision]
  }).pipe(runTimed, Effect.runPromise)

  expect(result).toEqual([7, 8, 9, 9])
})

test('checks at the five-second tick without sending an unchanged list', async () => {
  const result = await Effect.gen(function* () {
    const workspace = yield* fixture()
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
    const workspace = yield* fixture()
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

test('shares one read for a burst of hints across subscribers', async () => {
  const result = await Effect.gen(function* () {
    const workspace = yield* fixture()
    const left = yield* Stream.toPull(workspace.watch)
    const right = yield* Stream.toPull(workspace.watch)

    yield* left

    yield* right

    workspace.save('Running')

    for (let index = 0; index < 1000; index++) {
      workspace.changes.publish(anotherThread, 'Durable')
    }

    yield* TestClock.adjust('250 millis')

    return { left: yield* left, right: yield* right, reads: workspace.reads() }
  }).pipe(runTimed, Effect.runPromise)

  const updated: readonly [Workspace] = [
    { threads: [{ ...thread, status: 'Running' }], preview: false },
  ]

  expect(result).toEqual({ left: updated, right: updated, reads: 2 })
})

test('thread and project commands interrupt pacing but sustained wakes coalesce into one refresh', async () => {
  const result = await Effect.gen(function* () {
    const workspace = yield* fixture()
    const pull = yield* Stream.toPull(workspace.watch)

    yield* pull

    workspace.changes.publish(anotherThread, 'Durable')

    yield* TestClock.adjust('1 millis')

    workspace.save('Running')

    workspace.changes.publish(thread.id, 'Interactive')

    yield* TestClock.adjust('1 millis')

    const first = yield* Effect.forkChild(pull, { startImmediately: true })
    const command = first.pollUnsafe()

    workspace.save('Done')

    workspace.changes.publishWorkspace()

    yield* TestClock.adjust('1 millis')

    const second = yield* Effect.forkChild(pull, { startImmediately: true })
    const project = second.pollUnsafe()

    workspace.save('Idle')

    workspace.changes.publish(thread.id, 'Read')

    yield* TestClock.adjust('1 millis')

    const burst = workspace.reads()

    workspace.save('Failed')

    workspace.changes.publishWorkspace()

    yield* TestClock.adjust('250 millis')

    return { command, project, burst, latest: yield* pull, reads: workspace.reads() }
  }).pipe(runTimed, Effect.runPromise)

  expect(result).toEqual({
    command: Exit.succeed([{ threads: [{ ...thread, status: 'Running' }], preview: false }]),
    project: Exit.succeed([{ threads: [{ ...thread, status: 'Done' }], preview: false }]),
    burst: 3,
    latest: [{ threads: [{ ...thread, status: 'Failed' }], preview: false }],
    reads: 4,
  })
})

test('acknowledging a done thread clears its badge immediately and other reads leave the list alone', async () => {
  const result = await Effect.gen(function* () {
    const workspace = yield* fixture()

    workspace.save('Done')

    const pull = yield* Stream.toPull(workspace.watch)

    yield* pull

    const next = yield* Effect.forkChild(pull, { startImmediately: true })

    workspace.changes.publish(anotherThread, 'Read')

    yield* TestClock.adjust('1 millis')

    workspace.save('Idle')

    workspace.changes.publish(thread.id, 'Read')

    yield* TestClock.adjust('1 millis')

    const cleared = next.pollUnsafe()

    workspace.changes.publish(thread.id, 'Read')

    yield* TestClock.adjust('250 millis')

    return { cleared, reads: workspace.reads() }
  }).pipe(runTimed, Effect.runPromise)

  expect(result).toEqual({
    cleared: Exit.succeed([{ threads: [thread], preview: false }]),
    reads: 2,
  })
})

test('replays the current list to a new subscriber without another read', async () => {
  const result = await Effect.gen(function* () {
    const workspace = yield* fixture()
    const first = yield* Stream.toPull(workspace.watch)

    yield* first

    workspace.save('Running')

    workspace.changes.publish(thread.id, 'Durable')

    yield* TestClock.adjust('250 millis')

    yield* first

    workspace.save('Done')

    const late = yield* Stream.toPull(workspace.watch)
    const replay = yield* Effect.forkChild(late, { startImmediately: true })
    const received = replay.pollUnsafe()

    return {
      replay: received === undefined ? undefined : yield* received,
      reads: workspace.reads(),
    }
  }).pipe(runTimed, Effect.runPromise)

  expect(result).toEqual({
    replay: [{ threads: [{ ...thread, status: 'Running' }], preview: false }],
    reads: 2,
  })
})

test('reads while a subscriber remains and stops when the last subscriber leaves', async () => {
  const result = await Effect.gen(function* () {
    const workspace = yield* fixture()
    const owner = yield* Scope.Scope
    const leftScope = yield* Scope.fork(owner)
    const rightScope = yield* Scope.fork(owner)
    const left = yield* Stream.toPull(workspace.watch).pipe(Scope.provide(leftScope))
    const right = yield* Stream.toPull(workspace.watch).pipe(Scope.provide(rightScope))

    yield* left

    yield* right

    yield* Scope.close(leftScope, Exit.void)

    workspace.save('Running')

    workspace.changes.publish(thread.id, 'Durable')

    yield* TestClock.adjust('250 millis')

    const remaining = yield* right

    yield* Scope.close(rightScope, Exit.void)

    workspace.save('Done')

    workspace.changes.publish(thread.id, 'Durable')

    yield* TestClock.adjust('10 seconds')

    const idleReads = workspace.reads()
    const reopened = yield* Stream.toPull(workspace.watch)

    return { remaining, idleReads, reopened: yield* reopened, reads: workspace.reads() }
  }).pipe(runTimed, Effect.runPromise)

  expect(result).toEqual({
    remaining: [{ threads: [{ ...thread, status: 'Running' }], preview: false }],
    idleReads: 2,
    reopened: [{ threads: [{ ...thread, status: 'Done' }], preview: false }],
    reads: 3,
  })
})

test('keeps only the latest list for a slow subscriber', async () => {
  const result = await Effect.gen(function* () {
    const workspace = yield* fixture()
    const fast = yield* Stream.toPull(workspace.watch)
    const slow = yield* Stream.toPull(workspace.watch)

    yield* fast

    yield* slow

    workspace.save('Running')

    workspace.changes.publish(thread.id, 'Durable')

    yield* TestClock.adjust('250 millis')

    yield* fast

    workspace.save('Done')

    workspace.changes.publish(thread.id, 'Durable')

    yield* TestClock.adjust('250 millis')

    return { fast: yield* fast, slow: yield* slow }
  }).pipe(runTimed, Effect.runPromise)

  const latest: readonly [Workspace] = [
    { threads: [{ ...thread, status: 'Done' }], preview: false },
  ]

  expect(result).toEqual({ fast: latest, slow: latest })
})

test('sends the preview list once without reading it again', async () => {
  const result = await Effect.gen(function* () {
    const workspace = yield* fixture(true)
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

test('a committed append outside the run observer wakes the workspace and only its own thread', () =>
  run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject

      yield* Effect.gen(function* () {
        const { changes } = yield* serve(database, scriptedProvider([]))
        const workspace = yield* changes.subscribeWorkspace(() => false)
        const watched = yield* changes.subscribe(id)
        const other = yield* changes.subscribe(anotherThread)

        const sibling = yield* Effect.forkChild(other.take, { startImmediately: true })

        yield* ThreadStore.use((store) =>
          store.append(id, { _tag: 'RunEnded', runId: RunId.make('local') }),
        ).pipe(Effect.provide(ThreadStore.sqlite(database)))

        expect(Array.from(yield* workspace.take)).toEqual(['Durable'])

        expect(Array.from(yield* watched.take)).toEqual(['Durable'])

        expect(sibling.pollUnsafe()).toBeUndefined()
      }).pipe(Effect.scoped, Effect.provide(threadDatabaseWorkers(database)))
    }),
  ))

test('a monitored settled list skips idle reads, wakes on change and still catches a missed notice', () =>
  Effect.gen(function* () {
    const changes = makeThreadChanges()
    let snapshot: Workspace = { threads: [thread], preview: false }
    let reads = 0
    const listeners = new Set<() => void>()

    const watch = yield* makeWorkspaceWatch(
      {
        readWorkspace: () =>
          Effect.sync(() => {
            reads++

            return snapshot
          }),
        idle: {
          subscribe: (notify) =>
            Effect.acquireRelease(
              Effect.sync(() => listeners.add(notify)),
              () => Effect.sync(() => listeners.delete(notify)),
            ).pipe(Effect.asVoid),
          isSettled: (list) => list.threads[0]?.status === 'Idle',
        },
      },
      changes,
    )

    yield* Effect.gen(function* () {
      const first = yield* Stream.toPull(watch)
      const second = yield* Stream.toPull(watch)

      yield* first

      yield* second

      expect(listeners.size).toBe(1)

      yield* Effect.replicateEffect(TestClock.adjust('5 seconds'), 11)

      expect(reads).toBe(1)

      snapshot = { threads: [{ ...thread, title: 'Missed' }], preview: false }

      yield* TestClock.adjust('5 seconds')

      expect(reads).toBe(2)
      expect((yield* first)[0].threads[0]?.title).toBe('Missed')

      snapshot = { threads: [{ ...thread, status: 'Running' }], preview: false }

      for (const notify of listeners) {
        notify()
      }

      yield* TestClock.adjust('250 millis')

      expect(reads).toBe(3)
      expect((yield* first)[0].threads[0]?.status).toBe('Running')

      snapshot = { threads: [thread], preview: false }

      yield* TestClock.adjust('5 seconds')

      expect(reads).toBe(4)
      expect((yield* first)[0].threads[0]?.status).toBe('Idle')

      yield* Effect.replicateEffect(TestClock.adjust('5 seconds'), 8)

      snapshot = { threads: [{ ...thread, title: 'Immediate' }], preview: false }

      changes.publishWorkspace()

      expect((yield* first)[0].threads[0]?.title).toBe('Immediate')
      expect(reads).toBe(5)
    }).pipe(Effect.scoped)

    expect(listeners.size).toBe(0)
  }).pipe(runTimed, Effect.runPromise))
