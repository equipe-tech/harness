import { Database } from 'bun:sqlite'
import { beforeAll, expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { CellId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Deferred, Effect, Fiber, FileSystem, Layer } from 'effect'

import { CodeModeCells } from './code-mode-cells.ts'
import type { WorkerInbound, WorkerResponse } from './database-protocol.ts'
import { serverDatabase, threadDatabaseWorkers } from './thread-database.ts'
import { ThreadStore } from './thread-store.ts'

const runId = RunId.make('run')
const cellId = CellId.make('first')
const toolCallId = ToolCallId.make('exec')
const begin = { _tag: 'CellStarted', runId, cellId, toolCallId } as const
const end = { _tag: 'CellEnded', runId, cellId, status: 'Completed' } as const
const left = ThreadId.make('left')
const right = ThreadId.make('right')
const corrupt = ThreadId.make('corrupt')
const missing = ThreadId.make('missing')
const ignoredEvent = ThreadId.make('ignored-event')
const ignoredValues = ThreadId.make('ignored-values')

const queue = <A, E>(work: Effect.Effect<A, E>) =>
  Effect.forkChild(Effect.result(work), { startImmediately: true })

const scenario = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const filename = join(yield* fs.makeTempDirectoryScoped(), 'cells.sqlite')
  const sent = Deferred.makeUnsafe<void>()
  let watching = false
  let replies = 0

  class CellWriter extends Worker {
    override postMessage(message: WorkerInbound) {
      super.postMessage(message)

      if (
        watching &&
        message._tag === 'Append' &&
        message.group.some(
          (write) =>
            write.threadId === 'late' && write.events.some((event) => event._tag === 'CellEnded'),
        )
      ) {
        Deferred.doneUnsafe(sent, Effect.void)
      }
    }
  }

  const workers = threadDatabaseWorkers(filename, (url, readonly) => {
    const worker = readonly ? new Worker(url) : new CellWriter(url)

    if (!readonly) {
      worker.addEventListener('message', ({ data }: MessageEvent<WorkerResponse>) => {
        if (data._tag === 'Append') {
          replies++
        }
      })
    }

    return worker
  })

  return yield* Effect.gen(function* () {
    const store = yield* ThreadStore
    const cells = yield* CodeModeCells
    const database = yield* serverDatabase(filename)

    if (!database) {
      return yield* Effect.die('Expected a shared writer.')
    }

    using db = new Database(filename)

    db.run(
      `INSERT INTO thread_cell_values VALUES ('left', '[["old","1"]]'), ('corrupt', '[["private","bad"]]')`,
    )

    const grouped = <A, E>(work: Effect.Effect<A, E>) =>
      Effect.scoped(Effect.andThen(database.writer.sql.reserve, work))

    const starts = yield* grouped(
      Effect.forEach([left, corrupt, right], (id) => queue(store.startCell(id, begin))),
    )

    const snapshots = yield* Fiber.joinAll(starts)
    const startMessages = replies
    const rejected = yield* store.read(corrupt)

    yield* store.append(right, { _tag: 'RunCancelled', runId })

    yield* store.startCell(ignoredEvent, begin)

    yield* store.startCell(ignoredValues, begin)

    db.run(`CREATE TRIGGER skip_end BEFORE INSERT ON thread_events
      WHEN NEW.thread_id = 'ignored-event'
      BEGIN SELECT RAISE(IGNORE); END`)

    db.run(`CREATE TRIGGER skip_values BEFORE INSERT ON thread_cell_values
      WHEN NEW.thread_id = 'ignored-values'
      BEGIN SELECT RAISE(IGNORE); END`)

    const before = replies

    const pending = yield* grouped(
      Effect.forEach([left, missing, right, ignoredEvent, ignoredValues], (id) =>
        queue(
          id === right
            ? store.commitCell(
                id,
                { ...end, checkpoint: 'a'.repeat(64) },
                [],
                new SharedArrayBuffer(4),
              )
            : store.commitCell(id, end, [['new', '2']], new SharedArrayBuffer(4)),
        ),
      ),
    )

    const completed = yield* Fiber.joinAll(pending)
    const endMessages = replies - before
    const saved = yield* store.read(right)

    const ignored = yield* Effect.forEach([ignoredEvent, ignoredValues], (id) =>
      store.read(id).pipe(Effect.map((events) => events.map((event) => event._tag))),
    )

    const duplicate = yield* Effect.flip(store.commitCell(left, end, [], new SharedArrayBuffer(4)))

    const values = db
      .query('SELECT thread_id, entries FROM thread_cell_values ORDER BY thread_id')
      .values()

    const owner = { threadId: ThreadId.make('late'), runId }
    const entered = Deferred.makeUnsafe<void>()
    const release = Deferred.makeUnsafe<void>()

    const id = yield* cells.start({
      ...owner,
      toolCallId,
      source: 'store("late", 3); await tools.wait({})',
      tools: [{ name: 'wait', help: '' }],
      invoke: () =>
        Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.as({ _tag: 'Completed', content: null } as const),
        ),
    })

    yield* Deferred.await(entered)

    db.run('BEGIN IMMEDIATE')

    watching = true

    yield* Deferred.succeed(release, undefined)

    yield* Deferred.await(sent)

    const terminating = yield* Effect.forkChild(
      cells.observe(owner, id, {
        terminate: true,
        yieldRequested: Effect.never,
        yieldTimeMs: Infinity,
      }),
      { startImmediately: true },
    )

    db.run('ROLLBACK')

    const terminated = yield* Fiber.join(terminating)
    const last = (yield* store.read(owner.threadId)).at(-1)

    const late = db
      .query("SELECT entries FROM thread_cell_values WHERE thread_id = 'late'")
      .values()

    return {
      snapshots,
      startMessages,
      rejected,
      completed,
      endMessages,
      saved,
      ignored,
      duplicate,
      values,
      terminated,
      last,
      late,
    }
  }).pipe(
    Effect.provide(CodeModeCells.layer.pipe(Layer.provideMerge(ThreadStore.sqlite(filename)))),
    Effect.provide(workers),
  )
})

let observed: Effect.Success<typeof scenario>

beforeAll(async () => {
  observed = await scenario.pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
}, 35_000)

test('one worker reply returns each start snapshot and rejects a corrupt neighbor before appending', () => {
  expect(observed.startMessages).toBe(1)

  expect(observed.snapshots).toMatchObject([
    { _tag: 'Success', success: { snapshot: [['old', '1']], event: { sequence: 1 } } },
    { _tag: 'Failure', failure: { operation: 'append' } },
    { _tag: 'Success', success: { snapshot: [], event: { sequence: 1 } } },
  ])

  expect(observed.rejected).toEqual([])

  expect(JSON.stringify(observed.snapshots)).not.toContain('private')
})

test('a shared commit isolates missing starts, cancelled runs and completed writes', () => {
  expect(observed.endMessages).toBe(1)

  expect(observed.completed).toMatchObject([
    { _tag: 'Success', success: { status: 'Completed', sequence: 2 } },
    { _tag: 'Failure', failure: { operation: 'append' } },
    { _tag: 'Success', success: { status: 'Interrupted', sequence: 3 } },
    { _tag: 'Failure', failure: { operation: 'append' } },
    { _tag: 'Failure', failure: { operation: 'append' } },
  ])

  expect(observed.ignored).toEqual([['CellStarted'], ['CellStarted']])

  expect(observed.values).toEqual([
    ['corrupt', '[["private","bad"]]'],
    ['left', '[["old","1"],["new","2"]]'],
  ])

  expect(observed.saved.at(-1)).toMatchObject({ _tag: 'CellEnded', status: 'Interrupted' })
  expect(observed.saved.at(-1)).not.toHaveProperty('checkpoint')
  expect(observed.duplicate.operation).toBe('append')
})

test('termination reaches a dispatched commit waiting for another SQLite writer', () => {
  expect(observed.terminated.state).toEqual({ _tag: 'Interrupted', reason: 'Terminated' })
  expect(observed.last).toMatchObject({ _tag: 'CellEnded', status: 'Interrupted' })
  expect(observed.late).toEqual([])
})
