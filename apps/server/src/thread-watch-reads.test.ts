import { expect, test } from 'bun:test'

import { serverDatabase, threadDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { RunId, ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadFrame } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Fiber, Queue, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import { run, runTimed, threadProject } from './scenario.test-utils.ts'
import { makeThreadChanges } from './thread-changes.ts'
import { threadDetail, threadRevision } from './thread-detail.fixture.ts'
import { makeThreadWatchReads, watchThread } from './thread-watch.ts'
import type { ThreadRevision } from './workspace-thread-revision.ts'

const thread = ThreadId.make('thread')
const other = ThreadId.make('other')

const revision = (sequence: number): ThreadRevision => ({ ...threadRevision, sequence })

const snapshot = (id: ThreadId, title: string) => ({
  detail: { ...threadDetail, id, title },
  events: [],
  live: true,
})

const readThread = (id: ThreadId) => Effect.succeed(snapshot(id, 'Imported'))

test('tabs waiting for the same snapshot survive a disconnect and a newer read passes them', () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    let title = 'First'

    const reader = yield* makeThreadWatchReads({
      revision: () => Effect.succeed(revision(0)),
      readThread: (id) =>
        Effect.gen(function* () {
          const saved = snapshot(id, title)

          if (title === 'First') {
            title = 'Renamed'

            yield* Deferred.succeed(started, undefined)

            yield* Deferred.await(release)
          }

          return saved
        }),
    })

    const first = yield* Effect.forkChild(reader.readThread(thread), { startImmediately: true })
    const second = yield* Effect.forkChild(reader.readThread(thread), { startImmediately: true })

    yield* Deferred.await(started)

    yield* Fiber.interrupt(first)

    const newer = yield* Effect.forkChild(reader.readThread(thread), { startImmediately: true })

    expect((yield* Fiber.join(newer)).detail.title).toBe('Renamed')

    yield* Deferred.succeed(release, undefined)

    expect((yield* Fiber.join(second)).detail.title).toBe('First')
  }).pipe(Effect.scoped, Effect.timeout('10 seconds'), Effect.runPromise))

test('concurrent tabs share revision failures only within one workspace and thread', () =>
  Effect.gen(function* () {
    let missing = true

    const a = yield* makeThreadWatchReads({
      readThread,
      revision: (id) =>
        Effect.gen(function* () {
          if (id === thread && missing) {
            missing = false

            return yield* new WorkspaceError({ reason: 'NotFound' })
          }

          return revision(id === thread ? 3 : 5)
        }),
    })

    const b = yield* makeThreadWatchReads({
      readThread,
      revision: () => Effect.succeed(revision(7)),
    })

    const [left, right, sibling, remote, saved] = yield* Effect.all(
      [
        Effect.flip(a.revision(thread)),
        Effect.flip(a.revision(thread)),
        a.revision(other),
        b.revision(thread),
        a.readThread(thread),
      ],
      { concurrency: 'unbounded' },
    )

    expect([left.reason, right.reason]).toEqual(['NotFound', 'NotFound'])
    expect([sibling.sequence, remote.sequence]).toEqual([5, 7])
    expect(saved.detail.title).toBe('Imported')
    expect((yield* a.revision(thread)).sequence).toBe(3)
  }).pipe(Effect.scoped, Effect.timeout('10 seconds'), Effect.runPromise))

test('the last tab to disconnect interrupts its outstanding read', () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>()
    const stopped = yield* Deferred.make<void>()

    const reader = yield* makeThreadWatchReads({
      readThread: () => Effect.never,
      revision: () =>
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.ensuring(Deferred.succeed(stopped, undefined)),
        ),
    })

    const left = yield* Effect.forkChild(reader.revision(thread), { startImmediately: true })
    const right = yield* Effect.forkChild(reader.revision(thread), { startImmediately: true })

    yield* Deferred.await(started)

    yield* Fiber.interrupt(right)

    expect(yield* Deferred.isDone(stopped)).toBe(false)

    yield* Fiber.interrupt(left)

    expect(yield* Deferred.isDone(stopped)).toBe(true)
  }).pipe(Effect.scoped, Effect.timeout('10 seconds'), Effect.runPromise))

test('read acknowledgments and renames reach a watch while all background slots are blocked', () =>
  Effect.gen(function* () {
    const changes = makeThreadChanges()
    const started = yield* Queue.unbounded<ThreadId>()
    const block = (id: ThreadId) => Queue.offer(started, id).pipe(Effect.andThen(Effect.never))
    const runId = RunId.make('run')
    let readSequence = 0
    let savedTitle = 'First'

    const reader = yield* makeThreadWatchReads({
      revision: (id) =>
        id === thread ? Effect.succeed({ ...revision(1), readSequence, savedTitle }) : block(id),
      readThread: (id) =>
        id === thread
          ? Effect.succeed({
              detail: {
                ...snapshot(id, savedTitle).detail,
                status: readSequence === 0 ? 'Done' : 'Idle',
                sequence: 1,
              },
              events: [{ _tag: 'RunEnded', runId, sequence: 1, recordedAt: null }],
              live: true,
            })
          : block(id),
    })

    const pull = yield* Stream.toPull(
      watchThread(reader, { changes, tail: () => undefined }, thread),
    )

    expect(yield* pull).toMatchObject([{ _tag: 'Detail', thread: { status: 'Done' } }])

    for (let index = 0; index < 8; index++) {
      const id = ThreadId.make(`background-${index}`)

      yield* Effect.forkChild(reader.revision(id), { startImmediately: true })

      yield* Effect.forkChild(reader.readThread(id), { startImmediately: true })
    }

    yield* Effect.replicateEffect(Queue.take(started), 16)

    readSequence = 1

    changes.publish(thread, 'Read')

    expect(yield* pull).toEqual([{ _tag: 'Metadata', id: thread, sequence: 1, status: 'Idle' }])

    savedTitle = 'Renamed'

    changes.publish(thread, 'Interactive')

    expect(yield* pull).toMatchObject([{ _tag: 'Detail', thread: { title: 'Renamed' } }])
  }).pipe(
    Effect.scoped,
    Effect.provide(TestClock.layer()),
    Effect.timeout('10 seconds'),
    Effect.runPromise,
  ))

test('a waiting watch can leave while other threads still hold all revision slots', () =>
  Effect.gen(function* () {
    const started = yield* Queue.unbounded<ThreadId>()
    let saved = 4

    const reader = yield* makeThreadWatchReads({
      readThread,
      revision: (id) =>
        Queue.offer(started, id).pipe(
          Effect.andThen(id === thread ? Effect.sync(() => revision(saved++)) : Effect.never),
        ),
    })

    const watch = (id: ThreadId) =>
      Effect.forkChild(reader.revision(id), { startImmediately: true })

    const first = yield* watch(ThreadId.make('first'))

    const others = yield* Effect.forEach(Array.from({ length: 7 }), (_, index) =>
      watch(ThreadId.make(`active-${index}`)),
    )

    yield* Effect.replicateEffect(Queue.take(started), 8)

    const abandoned = yield* watch(other)
    const next = yield* watch(thread)

    expect((yield* reader.readThread(other)).detail.id).toBe(other)

    const sibling = yield* watch(thread)

    yield* Fiber.interrupt(abandoned)

    yield* Fiber.interrupt(first)

    expect(yield* Queue.take(started)).toBe(thread)

    expect((yield* Fiber.join(next)).sequence).toBe(4)
    expect((yield* Fiber.join(sibling)).sequence).toBe(4)

    yield* Fiber.interruptAll(others)
  }).pipe(Effect.scoped, Effect.timeout('10 seconds'), Effect.runPromise))

const busyCompletion = (blocked: 'revision' | 'readThread' | 'interactive', branchOnly = false) =>
  Effect.gen(function* () {
    const changes = makeThreadChanges()
    const entered = yield* Queue.unbounded<ThreadId>()
    const release = yield* Deferred.make<void>()
    const frames: Array<ThreadFrame> = []
    const reads: Array<string> = []
    const runId = RunId.make('completed')
    let finished = false
    let title = 'First'
    let branch = 'next'

    const enter = (id: ThreadId, kind: string): Effect.Effect<unknown> =>
      id === thread
        ? Effect.sync(() => reads.push(kind))
        : Queue.offer(entered, id).pipe(Effect.andThen(Deferred.await(release)))

    const reader = yield* makeThreadWatchReads({
      revision: (id) =>
        Effect.map(enter(id, 'revision'), () => ({
          ...revision(finished ? 2 : 1),
          savedTitle: title,
          branch: 'next',
        })),
      readThread: (id) =>
        Effect.map(enter(id, 'detail'), () => ({
          detail: finished
            ? { ...threadDetail, title, sequence: 2, status: 'Done' as const }
            : { ...threadDetail, title, branch, sequence: 1, status: 'Running' as const, runId },
          live: !finished,
          events: [],
        })),
    })

    yield* watchThread(reader, { changes, tail: () => undefined }, thread).pipe(
      Stream.runForEach((frame) => Effect.sync(() => frames.push(frame))),
      Effect.forkChild({ startImmediately: true }),
    )

    yield* TestClock.adjust(0)

    const count = blocked === 'interactive' ? 2 : 8

    for (let index = 0; index < count; index++) {
      const id = ThreadId.make(`blocked-${index}`)

      const occupy: Effect.Effect<unknown, WorkspaceError> =
        blocked === 'interactive' ? reader.immediate.revision(id) : reader[blocked](id)

      yield* Effect.forkChild(occupy, { startImmediately: true })
    }

    yield* Effect.replicateEffect(Queue.take(entered), count)

    if (branchOnly) {
      branch = 'changed'

      changes.publish(thread, 'Branch')
    } else {
      finished = true
    }

    changes.publish(thread, 'RunEnded')

    changes.publish(thread, 'Released')

    yield* TestClock.adjust(0)

    const queued = frames.slice(1)

    if (blocked !== 'interactive') {
      if (!branchOnly) {
        title = 'Renamed'
      }

      changes.publish(thread, 'Interactive')

      yield* TestClock.adjust(0)
    }

    const delivered = frames.slice(1)
    const started = reads.length

    yield* Deferred.succeed(release, undefined)

    yield* TestClock.adjust('250 millis')

    return { queued, delivered, later: frames.slice(2), remaining: reads.slice(started) }
  }).pipe(runTimed, Effect.runPromise)

for (const blocked of ['revision', 'readThread'] as const) {
  test(`a rename overtakes completion waiting for a background ${blocked} slot`, async () => {
    const result = await busyCompletion(blocked)

    expect(result).toMatchObject({
      queued: [],
      delivered: [{ _tag: 'Detail', thread: { sequence: 2, status: 'Done', title: 'Renamed' } }],
      later: [],
      remaining: [],
    })
  })
}

test('a completion reaches the watch while both interactive revision slots are occupied', async () => {
  const result = await busyCompletion('interactive')

  expect(result.queued).toMatchObject([
    { _tag: 'Detail', thread: { sequence: 2, status: 'Done', title: 'First' } },
  ])
})

test('an interactive wake keeps a branch hint from the interrupted completion read', async () => {
  const result = await busyCompletion('readThread', true)

  expect(result.delivered).toMatchObject([
    { _tag: 'Detail', thread: { sequence: 1, status: 'Running', branch: 'changed' } },
  ])
})

const lastReader = (scenario: 'Rename' | 'Revision' | 'Detail') =>
  run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject

      return yield* Effect.gen(function* () {
        const storage = yield* serverDatabase(database).pipe(
          Effect.filterOrFail((db) => db !== undefined),
        )

        const changes = makeThreadChanges()
        const frames: Array<ThreadFrame> = []
        const admitted: Array<string> = []
        const runId = RunId.make('run')
        const started = yield* Deferred.make<void>()
        const deliver = yield* Deferred.make<void>()
        let finished = false
        let title = 'First'

        if (scenario !== 'Detail') {
          yield* storage.reader.reserve
        }

        const checkout = (kind: string) =>
          Effect.scoped(storage.reader.reserve).pipe(
            Effect.orDie,
            Effect.tap(() => Effect.sync(() => admitted.push(kind))),
          )

        const reader = yield* makeThreadWatchReads({
          revision: () =>
            Effect.gen(function* () {
              yield* checkout('revision')

              if (finished && scenario === 'Detail') {
                yield* Deferred.succeed(started, undefined)

                yield* Deferred.await(deliver)
              }

              return { ...revision(finished ? 2 : 1), savedTitle: title }
            }),
          readThread: () =>
            Effect.map(checkout('detail'), () => ({
              detail: finished
                ? { ...threadDetail, id, title, sequence: 2, status: 'Done' as const }
                : { ...threadDetail, id, title, sequence: 1, status: 'Running' as const, runId },
              live: !finished,
              events: [],
            })),
        })

        yield* watchThread(reader, { changes, tail: () => undefined }, id).pipe(
          Stream.runForEach((frame) => Effect.sync(() => frames.push(frame))),
          Effect.forkChild({ startImmediately: true }),
        )

        yield* TestClock.adjust('50 millis')

        finished = true

        changes.publish(id, 'RunEnded')

        changes.publish(id, 'Released')

        if (scenario === 'Detail') {
          yield* Deferred.await(started)

          yield* storage.reader.reserve

          yield* Deferred.succeed(deliver, undefined)
        }

        yield* TestClock.adjust('50 millis')

        const early = admitted.slice(2)

        if (scenario === 'Rename') {
          title = 'Renamed'

          changes.publish(id, 'Interactive')
        }

        yield* TestClock.adjust('149 millis')

        const before = frames.slice(1)

        yield* TestClock.adjust('1 millis')

        return { early, before, later: frames.slice(1), admitted }
      }).pipe(
        Effect.scoped,
        Effect.provide(TestClock.layer()),
        Effect.provide(threadDatabaseWorkers(database)),
      )
    }),
  )

test('a completion leaves the last database reader for a rename before the deadline', async () => {
  expect(await lastReader('Rename')).toMatchObject({
    early: [],
    before: [{ _tag: 'Detail', thread: { status: 'Done', title: 'Renamed' } }],
    later: [{ _tag: 'Detail', thread: { status: 'Done', title: 'Renamed' } }],
    admitted: ['revision', 'detail', 'revision', 'detail'],
  })
})

test('a completion can use the last database reader at its original deadline', async () => {
  expect(await lastReader('Revision')).toMatchObject({
    early: [],
    before: [],
    later: [{ _tag: 'Detail', thread: { status: 'Done', title: 'First' } }],
    admitted: ['revision', 'detail', 'revision', 'detail'],
  })
})

test('a completion checks database capacity again between revision and detail', async () => {
  expect(await lastReader('Detail')).toMatchObject({
    early: ['revision'],
    before: [],
    later: [{ _tag: 'Detail', thread: { status: 'Done', title: 'First' } }],
    admitted: ['revision', 'detail', 'revision', 'detail'],
  })
})
