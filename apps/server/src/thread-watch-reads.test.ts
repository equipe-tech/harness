import { expect, test } from 'bun:test'

import { RunId, ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Fiber, Queue, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import { makeThreadChanges } from './thread-changes.ts'
import { makeThreadWatchReads, watchThread } from './thread-watch.ts'
import type { ThreadRevision } from './workspace.ts'

const thread = ThreadId.make('thread')
const other = ThreadId.make('other')

const revision = (sequence: number): ThreadRevision => ({
  sequence,
  readSequence: 0,
  branch: null,
  model: null,
  thinking: null,
  speed: null,
  account: null,
  archivedAt: null,
  savedTitle: null,
  projectName: null,
  pinnedAt: null,
  live: true,
  quota: undefined,
})

const snapshot = (id: ThreadId, title: string) => {
  const detail: ThreadDetail = {
    id,
    title,
    project: '/work',
    projectName: 'work',
    provider: 'Codex',
    status: 'Idle',
    runStartedAt: null,
    lastActivityAt: null,
    timeline: [],
    model: 'fixture',
    thinking: 'low',
    speed: 'standard',
    sequence: 0,
  }

  return { detail, events: [], live: true }
}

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
