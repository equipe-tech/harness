import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { ThreadId } from '@harness/contracts/ids'
import { Effect, FileSystem } from 'effect'

import { threadTaskProgressSql, workerTaskMode } from './open-task-runs.ts'
import { threadDatabaseWorkers } from './thread-database.ts'
import { readOpenTaskRuns, readTaskProgress, ThreadStore } from './thread-store.ts'

const database = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-task-runs-' })
  const filename = join(directory, 'threads.sqlite')

  yield* Effect.asVoid(ThreadStore).pipe(Effect.provide(ThreadStore.sqlite(filename)))

  return filename
})

test('recovery sees committed calls from another connection and tracks the whole coordinator revision', async () => {
  const result = await Effect.gen(function* () {
    const filename = yield* database
    using writer = new Database(filename)

    writer.run(`INSERT INTO thread_events (thread_id, sequence, payload) VALUES
      ('closed', 4, '{"_tag":"RunEnded"}'),
      ('closed', 2, '{"_tag":"TaskDelegated"}'),
      ('open', 3, '{"_tag":"WorkerMessaged"}'),
      ('open', 1, '{"_tag":"RunCancelled"}'),
      ('open', 4, '{"_tag":"RunPaused"}'),
      ('open', 5, '{"_tag":"InputWithdrawn"}'),
      ('worker', 1, '{"_tag":"QuestionAsked"}'),
      ('worker', 2, 'not json')`)

    const projected = writer.query('SELECT thread_id FROM thread_open_task_runs').values()

    writer.run('BEGIN IMMEDIATE')

    writer.run(`INSERT INTO thread_events (thread_id, sequence, payload)
      VALUES ('open', 6, '{"_tag":"RunEnded"}')`)

    const beforeCommit = yield* readOpenTaskRuns(filename)

    writer.run('ROLLBACK')

    const open = yield* readOpenTaskRuns(filename)

    const progress = yield* readTaskProgress(filename, [
      ThreadId.make('worker'),
      ThreadId.make('open'),
      ThreadId.make('worker'),
      ThreadId.make('missing'),
    ])

    writer.run(`INSERT INTO thread_events (thread_id, sequence, payload)
      VALUES ('open', 6, '{"_tag":"RunCancelled"}')`)

    return { projected, beforeCommit, open, progress, cancelled: yield* readOpenTaskRuns(filename) }
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise)

  expect(result).toEqual({
    projected: [['open']],
    beforeCommit: [{ threadId: ThreadId.make('open'), sequence: 5 }],
    open: [{ threadId: ThreadId.make('open'), sequence: 5 }],
    progress: [
      { threadId: ThreadId.make('open'), sequence: 4 },
      { threadId: ThreadId.make('worker'), sequence: 1 },
    ],
    cancelled: [],
  })
})

test('recovery restores earlier task state on truncation and forgets deleted threads', async () => {
  const result = await Effect.gen(function* () {
    const filename = yield* database
    using writer = new Database(filename)

    writer.run(`INSERT INTO thread_events (thread_id, sequence, payload) VALUES
      ('parent', 1, '{"_tag":"TaskAsked"}'),
      ('parent', 2, '{"_tag":"QuestionAsked"}'),
      ('parent', 3, '{"_tag":"RunEnded"}')`)

    writer.run("DELETE FROM thread_events WHERE thread_id = 'parent' AND sequence = 3")

    const reopened = yield* readOpenTaskRuns(filename)

    writer.run(`UPDATE thread_events SET thread_id = 'moved' WHERE sequence = 1`)

    const moved = yield* readOpenTaskRuns(filename)

    writer.run("DELETE FROM thread_events WHERE thread_id = 'moved'")

    return { reopened, moved, deleted: yield* readOpenTaskRuns(filename) }
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise)

  expect(result).toEqual({
    reopened: [{ threadId: ThreadId.make('parent'), sequence: 2 }],
    moved: [{ threadId: ThreadId.make('moved'), sequence: 1 }],
    deleted: [],
  })
})

test.each(['direct', 'worker'] as const)(
  '%s recovery repairs an obsolete task trigger with its original name',
  (reader) =>
    Effect.gen(function* () {
      const filename = yield* database
      using writer = new Database(filename)

      writer.exec(`
        DROP TRIGGER thread_open_task_insert;
        CREATE TRIGGER thread_open_task_insert AFTER INSERT ON thread_events BEGIN SELECT 1; END;
        INSERT INTO thread_events (thread_id, sequence, payload)
        VALUES ('waiting', 1, '{"_tag":"TaskAsked"}');
      `)

      const read = readOpenTaskRuns(filename)

      const open = yield* reader === 'worker'
        ? read.pipe(Effect.provide(threadDatabaseWorkers(filename)))
        : read

      expect(open).toEqual([{ threadId: ThreadId.make('waiting'), sequence: 1 }])

      const projected = writer.query('SELECT thread_id FROM thread_open_task_runs')

      expect(projected.values()).toEqual([['waiting']])

      writer.run(`INSERT INTO thread_events (thread_id, sequence, payload)
        VALUES ('waiting', 2, '{"_tag":"RunEnded"}')`)

      expect(projected.values()).toEqual([])
      expect(yield* readOpenTaskRuns(filename)).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise),
)

test('recovery repairs stale open and closed runs after an incomplete migration', async () => {
  const result = await Effect.gen(function* () {
    const filename = yield* database
    using writer = new Database(filename)

    writer.run(`INSERT INTO thread_events (thread_id, sequence, payload)
      VALUES ('closed', 1, '{"_tag":"TaskDelegated"}')`)

    writer.run('DROP TRIGGER thread_open_task_insert')

    writer.run(`INSERT INTO thread_events (thread_id, sequence, payload) VALUES
      ('closed', 2, '{"_tag":"RunEnded"}'),
      ('open', 1, '{"_tag":"TaskFinished"}')`)

    const repaired = yield* readOpenTaskRuns(filename)

    writer.run('DROP INDEX thread_events_worker_progress_case')

    const restored = yield* readOpenTaskRuns(filename)

    writer.run(`INSERT INTO thread_events (thread_id, sequence, payload)
      VALUES ('open', 2, '{"_tag":"RunEnded"}')`)

    return { repaired, restored, closed: yield* readOpenTaskRuns(filename) }
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise)

  expect(result).toEqual({
    repaired: [{ threadId: ThreadId.make('open'), sequence: 1 }],
    restored: [{ threadId: ThreadId.make('open'), sequence: 1 }],
    closed: [],
  })
})

test('progress reads use the earlier covering index only when its predicate matches', () =>
  Effect.gen(function* () {
    const filename = yield* database
    using db = new Database(filename)

    db.exec(`
      INSERT INTO thread_events (thread_id, sequence, payload) VALUES
        ('worker', 1, '{"_tag":"QuestionAsked"}'), ('worker', 2, '{"_tag":"InputQueued"}');
      DROP INDEX thread_events_worker_progress_case;
      CREATE INDEX thread_events_worker_progress ON thread_events (thread_id, sequence, payload)
        WHERE CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag')
          IN ('TaskDelegated', 'WorkerMessaged', 'TaskAsked', 'TaskFinished',
            'QuestionAsked', 'RunEnded', 'RunCancelled', 'RunPaused') END;
    `)

    const mode = workerTaskMode(db)

    if (mode === 'Empty') {
      throw new Error('Missing task schema')
    }

    const query = threadTaskProgressSql(mode.index)
    const plans = db.query<{ detail: string }, [string]>(`EXPLAIN QUERY PLAN ${query}`)
    const worker = '["worker"]'

    expect(plans.all(worker).map(({ detail }) => detail)).toContainEqual(
      expect.stringContaining('USING COVERING INDEX thread_events_worker_progress '),
    )

    using writer = new Database(filename)

    writer.exec(`
      DROP INDEX thread_events_worker_progress;
      CREATE INDEX thread_events_worker_progress ON thread_events (thread_id, sequence, payload)
        WHERE sequence > 10;
    `)

    expect(yield* readTaskProgress(filename, [ThreadId.make('worker')])).toEqual([
      { threadId: ThreadId.make('worker'), sequence: 1 },
    ])
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise))
