import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { threadDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { CreateThread } from '@harness/contracts/workspace-rpc'
import {
  ThreadCatalog,
  threadCatalogLayer,
  makeThreadAuthority,
} from '@harness/thread-runtime/thread-runtime'
import { Context, Deferred, Effect, Fiber, FileSystem, Layer, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import { observeActivity } from './scenario.test-utils.ts'
import { makeThreadChanges } from './thread-changes.ts'
import { watchThread } from './thread-watch.ts'
import { localWorkspace, WorkspaceReader } from './workspace.ts'

const id = ThreadId.make('resumed')
const ended = JSON.stringify({ _tag: 'RunEnded', runId: 'run' })
const started = JSON.stringify({ _tag: 'InputAccepted', runId: 'run', inputId: 'input' })

const withHistory = <A, E, R>(run: (db: Database, filename: string) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-workspace-status-' })
    const filename = join(directory, 'threads.sqlite')
    using db = new Database(filename)

    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE projects (path TEXT PRIMARY KEY, name TEXT, removed_at INTEGER) WITHOUT ROWID;
      CREATE TABLE threads (
        id TEXT PRIMARY KEY, cwd TEXT, model TEXT, thinking TEXT, speed TEXT, system_prompt TEXT, tool_mode TEXT,
        project TEXT, origin_input TEXT, read_sequence INTEGER NOT NULL DEFAULT 0, account TEXT, coordinator TEXT,
        archived_at INTEGER, title TEXT, pinned_at INTEGER, thread_group TEXT, lifecycle TEXT, position REAL
      ) WITHOUT ROWID;
      CREATE TABLE thread_starts (
        id TEXT PRIMARY KEY, origin_input TEXT UNIQUE, request TEXT, started_at INTEGER, failure TEXT,
        revision INTEGER NOT NULL DEFAULT 0
      ) WITHOUT ROWID;
      CREATE TABLE thread_events (
        thread_id TEXT, sequence INTEGER, payload TEXT, recorded_at INTEGER, PRIMARY KEY (thread_id, sequence)
      ) WITHOUT ROWID;
    `)

    return yield* run(db, filename)
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.timeout('30 seconds'))

const addThread = (db: Database, threadId: ThreadId, events: ReadonlyArray<string>) => {
  db.run(
    "INSERT INTO threads (id, cwd, model, thinking, speed, system_prompt, tool_mode) VALUES (?, '/project', 'gpt-6.2-sol', 'medium', 'standard', '', 'direct')",
    [threadId],
  )

  for (const [index, payload] of events.entries()) {
    db.run('INSERT INTO thread_events VALUES (?, ?, ?, ?)', [
      threadId,
      index + 1,
      payload,
      100 + index,
    ])
  }
}

test('publishes a repeated startup failure even when the watcher misses the running attempt', async () => {
  await Effect.runPromise(
    withHistory((db, filename) =>
      Effect.gen(function* () {
        const request: CreateThread = {
          inputId: InputId.make('initial'),
          text: 'Start',
          project: '/project',
          background: true,
          checkout: { _tag: 'NewWorktree', base: 'main', name: 'taken' },
          model: 'stub',
          thinking: 'low',
          speed: 'standard',
        }

        db.run(
          "INSERT INTO thread_starts (id, origin_input, request, started_at, failure) VALUES (?, ?, ?, 100, 'BranchNameConflict')",
          [id, request.inputId, JSON.stringify(request)],
        )

        const { starts } = Context.get(
          yield* Layer.build(threadCatalogLayer(filename)),
          ThreadCatalog,
        )

        const reader = yield* WorkspaceReader.pipe(
          Effect.provide(localWorkspace(filename, yield* makeThreadAuthority)),
        )

        const changes = makeThreadChanges()

        expect((yield* reader.readWorkspace()).threads[0]).toMatchObject({
          starting: true,
          status: 'Failed',
          alert: null,
        })

        const pull = yield* Stream.toPull(
          watchThread(reader, { changes, tail: () => undefined }, id),
        )

        expect(yield* pull).toMatchObject([
          { thread: { startup: { revision: 0, failure: 'BranchNameConflict' } } },
        ])

        expect(yield* starts.reserve(request)).toEqual({ _tag: 'Start', id })

        yield* starts.settle(id, 'BranchNameConflict')

        changes.publish(id, 'Interactive')

        expect(yield* pull).toMatchObject([
          { thread: { startup: { revision: 1, failure: 'BranchNameConflict' } } },
        ])
      }),
    ),
  )
})

const endingDuringProbe = (view: 'list' | 'detail', endAt: 'before' | 'after') =>
  withHistory((db, filename) =>
    Effect.gen(function* () {
      addThread(db, id, [started])

      const stop = yield* Deferred.make<void>()
      const ready = yield* Deferred.make<void>()

      const authority = yield* makeThreadAuthority

      const run = yield* authority
        .withOwnership(id, (owner) =>
          owner.trackRun(
            Deferred.succeed(ready, undefined).pipe(Effect.andThen(Deferred.await(stop))),
          ),
        )
        .pipe(Effect.forkChild({ startImmediately: true }))

      yield* Deferred.await(ready)

      const finish = Effect.sync(() =>
        db.run('INSERT INTO thread_events VALUES (?, 2, ?, 101)', [id, ended]),
      ).pipe(
        Effect.andThen(Deferred.succeed(stop, undefined)),
        Effect.andThen(Fiber.join(run)),
        Effect.orDie,
      )

      let first = true

      const probe = (thread: ThreadId) =>
        Effect.suspend(() => {
          const ending = endAt === 'before' || !first

          first = false

          return (ending ? finish : Effect.void).pipe(Effect.andThen(authority.isLive(thread)))
        })

      const reader = yield* WorkspaceReader.pipe(
        Effect.provide(localWorkspace(filename, observeActivity(authority, probe))),
      )

      return yield* (
        view === 'list'
          ? reader.readWorkspace().pipe(Effect.map(({ threads }) => threads[0]))
          : reader.GetThread({ id })
      ).pipe(Effect.ensuring(Deferred.succeed(stop, undefined)))
    }),
  )

test.each(['list', 'detail'] as const)(
  'reads the completed run in the %s when it ends before the history read',
  async (view) => {
    const thread = await Effect.runPromise(endingDuringProbe(view, 'before'))

    expect(thread).toMatchObject({ id, status: 'Done', lastActivityAt: 101 })
  },
)

test.each(['list', 'detail'] as const)(
  'keeps the earlier run live in the %s when it ends after the history read',
  async (view) => {
    const thread = await Effect.runPromise(endingDuringProbe(view, 'after'))

    expect(thread).toMatchObject({ id, status: 'Running', lastActivityAt: 100, runStartedAt: 100 })
  },
)

test('a read acknowledgment sends a new detail when the checkout changed without a thread hint', async () => {
  const frames = await Effect.runPromise(
    withHistory((db, filename) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const cwd = join(filename, '..', 'checkout')
        const head = join(cwd, '.git', 'HEAD')

        yield* fs.makeDirectory(join(cwd, '.git'), { recursive: true })

        yield* fs.writeFileString(head, 'ref: refs/heads/main\n')

        addThread(db, id, [started, ended])

        db.run('UPDATE threads SET cwd = ? WHERE id = ?', [cwd, id])

        const reader = yield* WorkspaceReader.pipe(
          Effect.provide(localWorkspace(filename, yield* makeThreadAuthority)),
        )

        const source = { changes: makeThreadChanges(), tail: () => undefined }
        const pull = yield* Stream.toPull(watchThread(reader, source, id))
        const first = yield* pull

        yield* fs.writeFileString(head, 'ref: refs/heads/review\n')

        db.run('UPDATE threads SET read_sequence = 2 WHERE id = ?', [id])

        source.changes.publish(id, 'Read')

        return [...first, ...(yield* pull)]
      }).pipe(Effect.provide(TestClock.layer())),
    ),
  )

  expect(frames).toMatchObject([
    { _tag: 'Detail', thread: { status: 'Done', branch: 'main', sequence: 2 } },
    { _tag: 'Detail', thread: { status: 'Idle', branch: 'review', sequence: 2 } },
  ])
})

test('a read acknowledgment cannot keep a paused run running after its transient owner exits', async () => {
  const frames = await Effect.runPromise(
    withHistory((db, filename) =>
      Effect.gen(function* () {
        const paused = JSON.stringify({
          _tag: 'RunPaused',
          runId: 'run',
          reason: 'InvalidRequest',
          message: 'Paused.',
        })

        addThread(db, id, [started, paused])

        const authority = yield* makeThreadAuthority
        const activity = [false, false, true]
        const probe = () => Effect.sync(() => activity.shift() ?? false)

        const reader = yield* WorkspaceReader.pipe(
          Effect.provide(localWorkspace(filename, observeActivity(authority, probe))),
        )

        const source = { changes: makeThreadChanges(), tail: () => undefined }
        const pull = yield* Stream.toPull(watchThread(reader, source, id))
        const first = yield* pull

        db.run('UPDATE threads SET read_sequence = 2 WHERE id = ?', [id])

        source.changes.publish(id, 'Read')

        const next = yield* Effect.forkChild(pull, { startImmediately: true })

        yield* TestClock.adjust('2 seconds')

        const second = yield* TestClock.withLive(Fiber.join(next).pipe(Effect.timeout('2 seconds')))

        return [...first, ...second]
      }).pipe(Effect.provide(TestClock.layer())),
    ),
  )

  expect(frames).toMatchObject([
    { _tag: 'Detail', thread: { status: 'Running', sequence: 2 } },
    {
      _tag: 'Detail',
      thread: { status: 'Failed', sequence: 2, failure: { reason: 'InvalidRequest' } },
    },
  ])
})

test('reads the replacement run start from refreshed list history', async () => {
  const { threads } = await Effect.runPromise(
    withHistory((db, filename) =>
      Effect.gen(function* () {
        addThread(db, id, [started])

        const replacement = JSON.stringify({
          _tag: 'InputAccepted',
          runId: 'replacement',
          inputId: 'next-input',
        })

        const activity = JSON.stringify({
          _tag: 'ToolCallStarted',
          runId: 'replacement',
          toolCallId: 'read',
        })

        const replace = yield* Effect.cached(
          Effect.sync(() =>
            db.run(
              'INSERT INTO thread_events VALUES (?, 2, ?, 101), (?, 3, ?, 102), (?, 4, ?, 103)',
              [id, ended, id, replacement, id, activity],
            ),
          ),
        )

        const authority = yield* makeThreadAuthority
        const probe = (thread: ThreadId) => replace.pipe(Effect.andThen(authority.isLive(thread)))

        const reader = yield* WorkspaceReader.pipe(
          Effect.provide(localWorkspace(filename, observeActivity(authority, probe))),
        )

        return yield* authority.withOwnership(id, (owner) => owner.trackRun(reader.readWorkspace()))
      }),
    ),
  )

  expect(threads).toMatchObject([{ id, status: 'Running', runStartedAt: 102, lastActivityAt: 103 }])
})

test('the list ignores unreadable legacy activity files and isolates unreadable saved runs', async () => {
  const { threads, detail } = await Effect.runPromise(
    withHistory((db, filename) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const active = ThreadId.make('broken-probe')
        const corrupt = ThreadId.make('broken-run')
        const malformed = ThreadId.make('invalid-json')
        const prior = ThreadId.make('only-old-run-is-broken')
        const key = new Bun.CryptoHasher('sha256').update(active).digest('hex')
        const locks = join(filename, '..', 'thread-locks')
        const invalid = JSON.stringify({ _tag: 'RunPaused', runId: 'old-run' })

        addThread(db, active, [
          JSON.stringify({
            _tag: 'InputQueued',
            inputId: 'input',
            text: 'Read the file.',
            delivery: 'Interrupt',
          }),
          started,
        ])

        addThread(db, corrupt, [started, invalid])

        addThread(db, malformed, ['invalid JSON'])

        addThread(db, prior, [
          invalid,
          JSON.stringify({ _tag: 'RunEnded', runId: 'old-run' }),
          started,
          ended,
        ])

        yield* fs.makeDirectory(locks)

        yield* fs.writeFileString(join(locks, `${key}.lock.active`), 'not a SQLite file'.repeat(16))

        const authority = yield* makeThreadAuthority

        const reader = yield* WorkspaceReader.pipe(
          Effect.provide(localWorkspace(filename, authority)),
        )

        const lifecycleIndex = db.query(
          "SELECT partial FROM pragma_index_list('thread_events') WHERE name = 'thread_events_lifecycle'",
        )

        expect(lifecycleIndex.get()).toBeNull()

        const original = yield* reader.readWorkspace()

        yield* Effect.asVoid(ThreadStore).pipe(Effect.provide(ThreadStore.sqlite(filename)))

        expect(lifecycleIndex.get()).toEqual({ partial: 1 })

        const indexed = yield* WorkspaceReader.use((projected) => projected.readWorkspace()).pipe(
          Effect.provide(localWorkspace(filename, authority)),
          Effect.provide(threadDatabaseWorkers(filename)),
        )

        expect(indexed).toEqual(original)

        return {
          threads: indexed.threads.map(({ id: threadId, status }) => [String(threadId), status]),
          detail: yield* reader.GetThread({ id: active }),
        }
      }),
    ),
  )

  expect(threads).toEqual([
    ['broken-probe', 'Failed'],
    ['broken-run', 'Failed'],
    ['invalid-json', 'Failed'],
    ['only-old-run-is-broken', 'Done'],
  ])

  expect(detail).toMatchObject({
    status: 'Failed',
    alert: { kind: 'Failed', sequence: 2, reason: 'RunInterrupted', paused: false },
    failure: { reason: 'RunInterrupted' },
    timeline: [{ _tag: 'Message', role: 'User', text: 'Read the file.' }],
  })
})

test('a parked thread wait stays running in the sidebar and detail until its direct result', async () => {
  await Effect.runPromise(
    withHistory((db, filename) =>
      Effect.gen(function* () {
        const wait = JSON.stringify({
          _tag: 'ItemCompleted',
          runId: 'run',
          responseId: 'response',
          item: {
            _tag: 'ToolCall',
            toolCallId: 'read',
            name: 'wait_thread',
            arguments: { request: 'review' },
          },
        })

        const start = JSON.stringify({ _tag: 'ToolCallStarted', runId: 'run', toolCallId: 'read' })

        const result = {
          _tag: 'ToolCallFinished',
          runId: 'run',
          toolCallId: 'read',
          outcome: { _tag: 'Completed', content: 'Ready' },
        }

        addThread(db, id, [
          started,
          wait,
          start,
          JSON.stringify({ ...result, nested: { cellId: 'nested', line: 1 } }),
          JSON.stringify({ ...result, runId: 'other' }),
        ])

        addThread(db, ThreadId.make('interrupted'), [started, start])

        addThread(db, ThreadId.make('unstarted'), [started, wait])

        const reader = yield* WorkspaceReader.pipe(
          Effect.provide(localWorkspace(filename, yield* makeThreadAuthority)),
        )

        const list = reader
          .readWorkspace()
          .pipe(
            Effect.map(({ threads }) =>
              threads.map((thread) => [String(thread.id), thread.status]),
            ),
          )

        const expected = [
          ['interrupted', 'Failed'],
          ['resumed', 'Running'],
          ['unstarted', 'Failed'],
        ]

        expect(yield* list).toEqual(expected)
        expect(yield* reader.GetThread({ id })).toMatchObject({ status: 'Running', alert: null })

        yield* Effect.gen(function* () {
          const store = yield* ThreadStore

          expect(
            db
              .query(
                "SELECT partial FROM pragma_index_list('thread_events') WHERE name = 'thread_events_workspace_waits'",
              )
              .get(),
          ).toEqual({ partial: 1 })

          expect(yield* list).toEqual(expected)

          yield* store.append(id, {
            _tag: 'ToolCallFinished',
            runId: RunId.make('run'),
            toolCallId: ToolCallId.make('read'),
            outcome: { _tag: 'Completed', content: 'result'.repeat(1000) },
          })

          expect((yield* list)[1]).toEqual(['resumed', 'Failed'])

          expect(yield* reader.GetThread({ id })).toMatchObject({
            failure: { reason: 'RunInterrupted' },
          })

          yield* store.append(id, { _tag: 'RunEnded', runId: RunId.make('run') })

          expect((yield* list)[1]).toEqual(['resumed', 'Done'])
        }).pipe(Effect.provide(ThreadStore.sqlite(filename)))
      }),
    ),
  )
})
