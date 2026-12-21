import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { QuotaLedger } from '@harness/agent-loop/quota-ledger'
import { serverDatabase, threadDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, RunId } from '@harness/contracts/ids'
import {
  ThreadCatalog,
  threadCatalogLayer,
  trackThreadRun,
} from '@harness/thread-runtime/thread-runtime'
import { Effect, Fiber, Layer, Queue, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import { makeIdleThreads } from './idle-threads.ts'
import { pollUntil, threadProject } from './scenario.test-utils.ts'
import { makeThreadChanges } from './thread-changes.ts'
import { makeThreadWatchReads, watchThread } from './thread-watch.ts'
import type { MeterSources } from './workspace-meters.ts'
import { noMeterSources } from './workspace-meters.ts'
import { WorkspaceReader, localWorkspace } from './workspace.ts'

const nextCheck = TestClock.testClockWith((clock) =>
  TestClock.withLive(
    pollUntil(
      Effect.sync(() => clock.stateUnsafe().sleeps.length),
      (count) => count > 0,
    ),
  ),
)

test('a stalled version baseline allows the first detail, timed checks and a wake on recovery', () =>
  Effect.gen(function* () {
    const { database, id } = yield* threadProject
    const replies = yield* Queue.unbounded<() => void>()
    let hold = false

    const workers = threadDatabaseWorkers(database, (url, readonly) => {
      const worker = new Worker(url)

      if (readonly) {
        worker.addEventListener('message', (event: MessageEvent<{ readonly _tag: string }>) => {
          if (hold && event.data._tag === 'Values') {
            hold = false

            event.stopImmediatePropagation()

            Queue.offerUnsafe(replies, () => {
              worker.dispatchEvent(new MessageEvent('message', { data: event.data }))
            })
          }
        })
      }

      return worker
    })

    yield* Effect.gen(function* () {
      const reader = yield* makeThreadWatchReads(yield* WorkspaceReader)
      const titles = yield* Queue.unbounded<string>()

      using external = new Database(database, { readwrite: true })

      hold = true

      yield* watchThread(reader, { changes: makeThreadChanges(), tail: () => undefined }, id).pipe(
        Stream.runForEach((frame) =>
          frame._tag === 'Detail' ? Queue.offer(titles, frame.thread.title) : Effect.void,
        ),
        Effect.forkChild({ startImmediately: true }),
      )

      const deliver = yield* Queue.take(replies)

      yield* Effect.gen(function* () {
        expect(yield* Queue.take(titles)).toBe('Untitled thread')

        external.run("UPDATE threads SET title='Waiting' WHERE id=?", [id])

        yield* TestClock.adjust('2 seconds')

        expect(yield* Queue.take(titles)).toBe('Waiting')

        external.run("UPDATE threads SET title='Ready' WHERE id=?", [id])
      }).pipe(Effect.ensuring(Effect.sync(deliver)))

      yield* TestClock.adjust('2 seconds')

      expect(yield* Queue.take(titles)).toBe('Ready')
    }).pipe(
      Effect.scoped,
      Effect.provide(localWorkspace(database)),
      Effect.provide(ThreadStore.sqlite(database)),
      Effect.provide(workers),
    )
  }).pipe(
    Effect.scoped,
    Effect.provide([BunServices.layer, TestClock.layer()]),
    Effect.timeout('10 seconds'),
    Effect.runPromise,
  ))

const settledMonitor = Effect.fnUntraced(function* (filename: string, sources: MeterSources) {
  const database = yield* serverDatabase(filename).pipe(
    Effect.filterOrFail((db) => db !== undefined),
  )

  const changed = yield* database.trackVersions

  return yield* makeIdleThreads(filename, Effect.succeed(changed), sources)
})

test('quiet watches skip thread reads until an external commit, a branch change or a quota change', () =>
  Effect.gen(function* () {
    const { fs, cwd, id, database: filename } = yield* threadProject

    const head = (name: string) =>
      fs.writeFileString(join(cwd, '.git', 'HEAD'), `ref: refs/heads/${name}\n`)

    yield* fs.makeDirectory(join(cwd, '.git'))

    yield* head('main')

    const connected = yield* Queue.unbounded<void>()
    let work = true

    const accounts = Effect.map(Queue.offer(connected, undefined), () =>
      (work ? ['work', 'other'] : ['other']).map((account) => ({
        id: account,
        label: account,
        provider: 'Codex' as const,
      })),
    )

    const sources = { ...noMeterSources, accounts }
    const ledger = yield* Layer.build(QuotaLedger.sqlite(filename))
    const { observe } = yield* QuotaLedger.pipe(Effect.provide(ledger))
    const shared = { provider: 'Codex', observedAt: 0, window: 300, resetsAt: 50_000 }

    yield* observe({ ...shared, account: 'work', usedPercent: 40 })

    yield* observe({ ...shared, account: 'other', usedPercent: 70, resetsAt: 8000 })

    yield* Effect.gen(function* () {
      const workspace = yield* WorkspaceReader
      const requested = yield* Queue.unbounded<string>()

      const reader = yield* makeThreadWatchReads({
        ...workspace,
        idleThread: (yield* settledMonitor(filename, sources)).subscribe,
        revision: (thread) =>
          Queue.offer(requested, thread).pipe(Effect.andThen(workspace.revision(thread))),
      })

      const source = { changes: makeThreadChanges(), tail: () => undefined }
      const pull = yield* Stream.toPull(watchThread(reader, source, id))

      const view = Effect.map(pull, ([frame]) =>
        frame._tag === 'Detail'
          ? [frame.thread.title, frame.thread.branch, frame.thread.meters?.quota?.usedPercent]
          : frame._tag,
      )

      expect(yield* view).toEqual(['Untitled thread', 'main', 40])
      expect(yield* Queue.clear(requested)).toEqual([id])

      yield* head('topic')

      yield* TestClock.adjust('2 seconds')

      expect(yield* view).toEqual(['Untitled thread', 'topic', 40])
      expect(yield* Queue.clear(requested)).toEqual([id])

      yield* Queue.clear(connected)

      const next = yield* Effect.forkChild(view, { startImmediately: true })

      yield* TestClock.adjust('2 seconds')

      yield* Queue.take(connected)

      expect(yield* Queue.clear(requested)).toEqual([])

      work = false

      yield* TestClock.adjust('2 seconds')

      expect(yield* Fiber.join(next)).toEqual(['Untitled thread', 'topic', 70])

      const tick = nextCheck.pipe(
        Effect.andThen(TestClock.adjust('2 seconds')),
        Effect.andThen(view),
      )

      expect(yield* tick).toEqual(['Untitled thread', 'topic', undefined])

      work = true

      source.changes.publish(id, 'Interactive')

      expect(yield* view).toEqual(['Untitled thread', 'topic', 40])

      work = false

      expect(yield* tick).toEqual(['Untitled thread', 'topic', undefined])

      using external = new Database(filename, { readwrite: true })

      external.run("UPDATE threads SET title='Updated' WHERE id=?", [id])

      expect(yield* tick).toEqual(['Updated', 'topic', undefined])
    }).pipe(
      Effect.scoped,
      Effect.provide(localWorkspace(filename, undefined, sources)),
      Effect.provide(ThreadStore.sqlite(filename)),
      Effect.provide(threadDatabaseWorkers(filename)),
    )
  }).pipe(
    Effect.scoped,
    Effect.provide([BunServices.layer, TestClock.layer()]),
    Effect.timeout('10 seconds'),
    Effect.runPromise,
  ))

test('one-off reads and closed tabs cannot advance the quota deadline of an open tab', () =>
  Effect.gen(function* () {
    const { database, id, cwd } = yield* threadProject
    const catalog = yield* Layer.build(threadCatalogLayer(database))
    const threads = yield* ThreadCatalog.pipe(Effect.provide(catalog))

    const other = yield* threads.create({
      cwd,
      model: 'stub',
      account: 'personal',
      thinking: 'low',
      speed: 'standard',
      systemPrompt: 'Fixture',
    })

    const ledger = yield* Layer.build(QuotaLedger.sqlite(database))
    const { observe } = yield* QuotaLedger.pipe(Effect.provide(ledger))
    const common = { provider: 'Codex', window: 300, observedAt: 0 }

    const accounts = Effect.succeed(
      ['work', 'personal'].map((account) => ({
        provider: 'Codex' as const,
        id: account,
        label: account,
      })),
    )

    const sources = { ...noMeterSources, accounts }

    yield* observe({ ...common, account: 'work', usedPercent: 70, resetsAt: 6000 })

    yield* observe({ ...common, account: 'personal', usedPercent: 20, resetsAt: 4000 })

    yield* Effect.gen(function* () {
      const workspace = yield* WorkspaceReader
      const { subscribe } = yield* settledMonitor(database, sources)

      const ticks = yield* Queue.unbounded<void>()
      let wakes = 0

      const reader = yield* makeThreadWatchReads({
        ...workspace,
        idleThread: ({ view, wake }) =>
          subscribe({
            view,
            wake: () => {
              wakes++

              wake()
            },
          }),
      })

      const source = { changes: makeThreadChanges(), tail: () => undefined }
      const pull = yield* Stream.toPull(watchThread(reader, source, id))

      expect(yield* pull).toMatchObject([{ thread: { meters: { quota: { usedPercent: 70 } } } }])

      yield* subscribe({ wake: () => Queue.offerUnsafe(ticks, undefined), view: () => undefined })

      const tick = TestClock.adjust('2 seconds').pipe(Effect.andThen(Queue.take(ticks)))

      yield* tick

      wakes = 0

      expect((yield* workspace.GetThread({ id: other })).meters?.quota?.usedPercent).toBe(20)

      yield* Effect.gen(function* () {
        const close = yield* Stream.toPull(watchThread(reader, source, other))

        expect(yield* close).toMatchObject([{ thread: { meters: { quota: { usedPercent: 20 } } } }])
      }).pipe(Effect.scoped)

      yield* tick

      expect(wakes).toBe(0)

      yield* tick

      expect(wakes).toBe(1)
    }).pipe(
      Effect.scoped,
      Effect.provide(localWorkspace(database, undefined, sources)),
      Effect.provide(ThreadStore.sqlite(database)),
      Effect.provide(threadDatabaseWorkers(database)),
    )
  }).pipe(
    Effect.scoped,
    Effect.provide([BunServices.layer, TestClock.layer()]),
    Effect.timeout('10 seconds'),
    Effect.runPromise,
  ))

test('a move on the same branch updates the detail and watches the new checkout', () =>
  Effect.gen(function* () {
    const { fs, directory, cwd, id, database } = yield* threadProject
    const moved = join(directory, 'moved')

    for (const path of [cwd, moved]) {
      yield* fs.makeDirectory(join(path, '.git'), { recursive: true })

      yield* fs.writeFileString(join(path, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    }

    const workspace = yield* WorkspaceReader.pipe(Effect.provide(localWorkspace(database)))
    const changes = makeThreadChanges()

    const { subscribe } = yield* makeIdleThreads(
      database,
      Effect.succeed(Effect.succeed(false)),
      noMeterSources,
    )

    const reader = yield* makeThreadWatchReads({ ...workspace, idleThread: subscribe })
    const pull = yield* Stream.toPull(watchThread(reader, { changes, tail: () => undefined }, id))

    expect(yield* pull).toMatchObject([{ _tag: 'Detail', thread: { cwd, branch: 'main' } }])

    using external = new Database(database, { readwrite: true })

    external.run('UPDATE threads SET cwd=? WHERE id=?', [moved, id])

    expect((yield* reader.revision(id)).cwd).toBe(moved)

    changes.publish(id, 'Interactive')

    expect(yield* pull).toMatchObject([{ _tag: 'Detail', thread: { cwd: moved, branch: 'main' } }])

    yield* fs.writeFileString(join(moved, '.git', 'HEAD'), 'ref: refs/heads/topic\n')

    yield* TestClock.adjust('2 seconds')

    expect(yield* pull).toMatchObject([{ _tag: 'Detail', thread: { cwd: moved, branch: 'topic' } }])
  }).pipe(
    Effect.scoped,
    Effect.provide([BunServices.layer, TestClock.layer()]),
    Effect.timeout('10 seconds'),
    Effect.runPromise,
  ))

test('one clock serves both tabs and checks the run activity lock without a database write', () =>
  Effect.gen(function* () {
    const { database, id } = yield* threadProject

    yield* Effect.gen(function* () {
      const store = yield* ThreadStore
      const inputId = InputId.make('start')

      yield* store.appendBatch(id, [
        {
          _tag: 'InputQueued',
          inputId,
          text: 'Start',
          delivery: 'Interrupt',
          attachments: [],
          mentions: [],
        },
        { _tag: 'InputAccepted', inputId, runId: RunId.make('open') },
      ])

      const reader = yield* makeThreadWatchReads(yield* WorkspaceReader)

      const stream = watchThread(
        reader,
        { changes: makeThreadChanges(), tail: () => undefined },
        id,
      )

      const tab = Effect.map(Stream.toPull(stream), (pull) =>
        Effect.map(pull, ([frame]) => (frame._tag === 'Detail' ? frame.thread.status : frame._tag)),
      )

      const active = yield* tab

      expect(yield* active).toBe('Failed')

      const check = Effect.andThen(nextCheck, TestClock.adjust('2 seconds'))

      yield* Effect.gen(function* () {
        const other = yield* tab

        expect(yield* other).toBe('Failed')
        expect(yield* nextCheck).toBe(1)

        const during = yield* trackThreadRun(
          database,
          id,
          check.pipe(Effect.andThen(Effect.all([active, other], { concurrency: 2 }))),
        )

        expect(during).toEqual(['Running', 'Running'])
      }).pipe(Effect.scoped)

      yield* check

      expect(yield* active).toBe('Failed')
    }).pipe(
      Effect.scoped,
      Effect.provide(localWorkspace(database)),
      Effect.provide(ThreadStore.sqlite(database)),
      Effect.provide(threadDatabaseWorkers(database)),
    )

    const pending = yield* TestClock.testClockWith((clock) =>
      Effect.sync(() => clock.stateUnsafe().sleeps.length),
    )

    expect(pending).toBe(0)
  }).pipe(
    Effect.scoped,
    Effect.provide([BunServices.layer, TestClock.layer()]),
    Effect.timeout('10 seconds'),
    Effect.runPromise,
  ))
