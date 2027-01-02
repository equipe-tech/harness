import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { ThreadCatalog, threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, Fiber, FileSystem, Layer, Queue } from 'effect'
import { TestClock } from 'effect/testing'

import { git } from './git-checkout.ts'
import { runWithFiles as run, snapshotProject, writeFile } from './run-snapshot.fixture.ts'
import { makeRunSnapshots } from './run-snapshots.ts'
import type { RunSnapshots } from './run-snapshots.ts'
import { createThread } from './scenario.test-utils.ts'
import { residentThread } from './thread-lookup.ts'

const settings = { model: 'stub', thinking: 'low', speed: 'standard' } as const

const scenario = Effect.gen(function* () {
  const { root, project } = yield* snapshotProject
  const database = join(root, 'threads.sqlite')
  const thread = yield* createThread(database, project)

  const services = yield* Layer.build(
    Layer.merge(ThreadStore.sqlite(database), threadCatalogLayer(database)),
  )

  const store = Context.get(services, ThreadStore)
  const catalog = Context.get(services, ThreadCatalog)
  const saved = yield* Queue.unbounded<ThreadId>()

  const open = makeRunSnapshots(database, residentThread(catalog), (id) => {
    Queue.offerUnsafe(saved, id)
  })

  const append = (snapshots: RunSnapshots, event: ThreadEventData, id: ThreadId) =>
    Effect.map(store.append(id, event), (appended) => {
      snapshots.observe({ _tag: 'EventAppended', threadId: id, event: appended })
    })

  const begin = Effect.fnUntraced(function* (snapshots: RunSnapshots, name: string, id = thread) {
    const inputId = InputId.make(crypto.randomUUID())

    yield* store.append(id, {
      _tag: 'InputQueued',
      inputId,
      text: 'Change a file.',
      delivery: 'Interrupt',
      attachments: [],
      mentions: [],
    })

    yield* append(snapshots, { _tag: 'InputAccepted', inputId, runId: RunId.make(name) }, id)
  })

  const started = (snapshots: RunSnapshots, name: string, id = thread) =>
    Effect.andThen(begin(snapshots, name, id), snapshots.beforeTool(id, RunId.make(name)))

  const end = (snapshots: RunSnapshots, event: ThreadEventData, id = thread) =>
    Effect.andThen(append(snapshots, event, id), Queue.take(saved))

  const finish = (snapshots: RunSnapshots, name: string, id = thread) =>
    end(snapshots, { _tag: 'RunEnded', runId: RunId.make(name) }, id)

  const edit = (path: string, text = `${path}\n`) => writeFile(join(project, path), text)

  const files = (snapshots: RunSnapshots, name: string, id = thread) =>
    Effect.map(snapshots.files(id, RunId.make(name)), ({ files: found }) =>
      found.map(({ path }) => path),
    )

  return {
    root,
    project,
    database,
    thread,
    store,
    catalog,
    saved,
    open,
    begin,
    started,
    end,
    finish,
    edit,
    files,
  }
})

const blockedFiles = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const reached = yield* Queue.unbounded<void>()
  const state = { blocked: false }

  const files: FileSystem.FileSystem = {
    ...fs,
    stat: (path) =>
      Effect.suspend(() =>
        state.blocked
          ? Effect.andThen(Queue.offer(reached, undefined), Effect.never)
          : fs.stat(path),
      ),
  }

  return { files, state, reached: Queue.take(reached) }
})

test('each run shows its own changes, and an edit between two runs belongs to neither', () =>
  run(
    Effect.gen(function* () {
      const { thread, open, started, finish, edit, files } = yield* scenario
      const snapshots = yield* open

      yield* edit('before.txt')

      yield* started(snapshots, 'first')

      yield* edit('first.txt', 'one\ntwo\n')

      yield* finish(snapshots, 'first')

      yield* edit('between.txt')

      yield* started(snapshots, 'second')

      yield* edit('first.txt', 'one\n')

      yield* finish(snapshots, 'second')

      yield* started(snapshots, 'answer')

      yield* finish(snapshots, 'answer')

      expect(yield* snapshots.changes(thread)).toMatchObject([
        { runId: 'first', files: 1, additions: 2, deletions: 0 },
        { runId: 'second', files: 1, additions: 0, deletions: 1 },
      ])

      expect(yield* files(snapshots, 'first')).toEqual(['first.txt'])
      expect(yield* files(snapshots, 'second')).toEqual(['first.txt'])
    }),
  ))

test('a start that misses its budget falls back to the end of the previous run', () =>
  run(
    Effect.gen(function* () {
      const { thread, open, begin, started, finish, edit, files } = yield* scenario
      const { files: slow, state, reached } = yield* blockedFiles
      const snapshots = yield* open.pipe(Effect.provideService(FileSystem.FileSystem, slow))

      const missBudget = Effect.fnUntraced(function* (name: string) {
        state.blocked = true

        yield* begin(snapshots, name)

        yield* reached

        const waiting = yield* Effect.forkChild(snapshots.beforeTool(thread, RunId.make(name)))

        yield* TestClock.adjust('4900 millis')

        expect(waiting.pollUnsafe()).toBeUndefined()

        yield* TestClock.adjust('100 millis')

        yield* Fiber.join(waiting)

        state.blocked = false
      })

      yield* missBudget('unknown')

      yield* edit('unknown.txt')

      yield* finish(snapshots, 'unknown')

      expect(yield* snapshots.changes(thread)).toEqual([])

      yield* edit('between.txt')

      yield* missBudget('fallback')

      yield* edit('fallback.txt')

      yield* finish(snapshots, 'fallback')

      expect(yield* files(snapshots, 'fallback')).toEqual(['between.txt', 'fallback.txt'])

      yield* started(snapshots, 'fresh')

      yield* edit('fresh.txt')

      yield* finish(snapshots, 'fresh')

      expect(yield* files(snapshots, 'fresh')).toEqual(['fresh.txt'])
    }).pipe(Effect.provide(TestClock.layer())),
  ))

test('stopped, failed and paused runs show their changes, and a resumed run keeps its start', () =>
  run(
    Effect.gen(function* () {
      const { thread, open, started, end, finish, edit, files } = yield* scenario
      const snapshots = yield* open
      const failure = { reason: 'InvalidRequest', message: 'Fixture failure.' } as const

      yield* started(snapshots, 'stopped')

      yield* edit('stopped.txt')

      yield* end(snapshots, { _tag: 'RunCancelled', runId: RunId.make('stopped') })

      yield* started(snapshots, 'failed')

      yield* edit('failed.txt')

      yield* end(snapshots, { _tag: 'RunEnded', runId: RunId.make('failed'), failure })

      yield* started(snapshots, 'paused')

      yield* edit('before-pause.txt')

      yield* end(snapshots, { _tag: 'RunPaused', runId: RunId.make('paused'), ...failure })

      expect(yield* files(snapshots, 'paused')).toEqual(['before-pause.txt'])

      yield* snapshots.beforeTool(thread, RunId.make('paused'))

      yield* edit('after-pause.txt')

      yield* finish(snapshots, 'paused')

      expect(yield* files(snapshots, 'stopped')).toEqual(['stopped.txt'])
      expect(yield* files(snapshots, 'failed')).toEqual(['failed.txt'])
      expect(yield* files(snapshots, 'paused')).toEqual(['after-pause.txt', 'before-pause.txt'])
      expect(yield* snapshots.changes(thread)).toHaveLength(3)
    }),
  ))

test('a run recovered after a restart keeps its start, and one that ended unseen is finished', () =>
  run(
    Effect.gen(function* () {
      const { thread, store, saved, open, started, finish, edit, files } = yield* scenario

      const restart = <A, E, R>(work: (snapshots: RunSnapshots) => Effect.Effect<A, E, R>) =>
        Effect.scoped(Effect.flatMap(open, work))

      yield* restart((snapshots) =>
        Effect.andThen(started(snapshots, 'recovered'), edit('before-restart.txt')),
      )

      yield* restart(
        Effect.fnUntraced(function* (snapshots) {
          yield* snapshots.beforeTool(thread, RunId.make('recovered'))

          yield* edit('after-restart.txt')

          yield* finish(snapshots, 'recovered')

          expect(yield* files(snapshots, 'recovered')).toEqual([
            'after-restart.txt',
            'before-restart.txt',
          ])

          yield* started(snapshots, 'unseen')

          yield* edit('unseen.txt')
        }),
      )

      yield* store.append(thread, { _tag: 'RunEnded', runId: RunId.make('unseen') })

      yield* restart(
        Effect.fnUntraced(function* (snapshots) {
          yield* Queue.take(saved)

          expect(yield* files(snapshots, 'unseen')).toEqual(['unseen.txt'])
        }),
      )
    }),
  ))

test('two threads in one checkout both show an edit made while both ran', () =>
  run(
    Effect.gen(function* () {
      const { database, project, thread, open, started, finish, edit, files } = yield* scenario
      const other = yield* createThread(database, project)
      const snapshots = yield* open

      yield* Effect.all([started(snapshots, 'mine'), started(snapshots, 'theirs', other)], {
        concurrency: 2,
      })

      yield* edit('mine.txt')

      yield* edit('theirs.txt')

      yield* finish(snapshots, 'mine')

      yield* edit('later.txt')

      yield* finish(snapshots, 'theirs', other)

      expect(yield* files(snapshots, 'mine', thread)).toEqual(['mine.txt', 'theirs.txt'])

      expect(yield* files(snapshots, 'theirs', other)).toEqual([
        'later.txt',
        'mine.txt',
        'theirs.txt',
      ])
    }),
  ))

test('workers and editing side chats show changes, and read-only ones save nothing', () =>
  run(
    Effect.gen(function* () {
      const { project, thread, catalog, open, started, finish, edit, files } = yield* scenario
      const snapshots = yield* open
      const worker = ThreadId.make('worker')
      const editing = ThreadId.make('editing')
      const reading = ThreadId.make('reading')

      yield* catalog.prepareWorker(worker, thread)

      for (const [id, access] of [
        [editing, 'Edits'],
        [reading, 'ReadOnly'],
      ] as const) {
        yield* catalog.sideChats.create({
          id,
          parent: thread,
          through: 0,
          access,
          settings,
          account: null,
        })
      }

      yield* started(snapshots, 'work', worker)

      yield* edit('work.txt')

      yield* finish(snapshots, 'work', worker)

      yield* started(snapshots, 'side', editing)

      yield* edit('side.txt')

      yield* finish(snapshots, 'side', editing)

      const refs = git(project, ['for-each-ref', '--format=%(refname)', 'refs/harness'])
      const before = yield* refs

      yield* started(snapshots, 'question', reading)

      expect(yield* files(snapshots, 'work', worker)).toEqual(['work.txt'])
      expect(yield* files(snapshots, 'side', editing)).toEqual(['side.txt'])
      expect(yield* refs).toBe(before)
    }),
  ))

test('a folder without Git and a history from before the feature show nothing', () =>
  run(
    Effect.gen(function* () {
      const { root, database, thread, store, open, started, finish } = yield* scenario
      const plain = join(root, 'plain')

      yield* writeFile(join(plain, 'note.txt'), 'note\n')

      const id = yield* createThread(database, plain)

      yield* store.append(thread, { _tag: 'RunEnded', runId: RunId.make('old') })

      const snapshots = yield* open

      yield* started(snapshots, 'plain', id)

      yield* writeFile(join(plain, 'note.txt'), 'edited\n')

      yield* finish(snapshots, 'plain', id)

      const missing = yield* Effect.flip(snapshots.files(thread, RunId.make('old')))

      expect(yield* snapshots.changes(id)).toEqual([])
      expect(yield* snapshots.changes(thread)).toEqual([])
      expect(missing.reason).toBe('NotFound')
    }),
  ))

test('the diff of a run opens after its worktree was removed', () =>
  run(
    Effect.gen(function* () {
      const { root, project, database, open, started, finish, files } = yield* scenario
      const worktree = join(root, 'worktree')

      yield* git(project, ['worktree', 'add', '--quiet', '-b', 'task', worktree])

      const id = yield* createThread(database, worktree)
      const snapshots = yield* open

      yield* started(snapshots, 'task', id)

      yield* writeFile(join(worktree, 'task.txt'), 'task\n')

      yield* finish(snapshots, 'task', id)

      yield* git(project, ['worktree', 'remove', '--force', worktree])

      expect(yield* files(snapshots, 'task', id)).toEqual(['task.txt'])
    }),
  ))

test('deleting a thread removes its snapshots and keeps those of the others', () =>
  run(
    Effect.gen(function* () {
      const { database, project, thread, catalog, open, started, finish, edit, files } =
        yield* scenario

      const other = yield* createThread(database, project)
      const snapshots = yield* open

      yield* started(snapshots, 'deleted')

      yield* edit('deleted.txt')

      yield* finish(snapshots, 'deleted')

      yield* started(snapshots, 'kept', other)

      yield* edit('kept.txt')

      yield* finish(snapshots, 'kept', other)

      const refs = Effect.map(
        git(project, ['for-each-ref', '--format=%(refname)', 'refs/harness']),
        (listed) => listed.split('\n'),
      )

      expect(yield* refs).toHaveLength(4)

      yield* catalog.deletions.remove(thread, yield* catalog.deletions.snapshot(thread), null)

      yield* Fiber.join(yield* snapshots.release([thread]))

      expect(yield* refs).toHaveLength(2)
      expect(yield* snapshots.changes(thread)).toEqual([])
      expect(yield* files(snapshots, 'kept', other)).toEqual(['kept.txt'])
    }),
  ))
