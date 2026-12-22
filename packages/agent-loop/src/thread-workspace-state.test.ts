import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import type { WorkspaceCheckpoint } from '@harness/contracts/workspace-sync'
import { Effect, FileSystem } from 'effect'

import { previousTaskTriggers } from './open-task-runs.ts'
import { serverDatabase, threadDatabaseWorkers } from './thread-database.ts'
import type { WorkspaceSnapshotData } from './thread-database.ts'
import { readOpenTaskRuns, ThreadStore, workspaceStateTriggers } from './thread-store.ts'
import { workspaceTriggerStatements } from './thread-workspace-state.ts'
import { open, seedCatalog } from './workspace-change-journal.fixture.ts'
import { installWorkspaceJournal } from './workspace-change-journal.ts'

const firstRow = (snapshot: WorkspaceSnapshotData | null) => {
  const row = snapshot?.rows[0]

  if (row === undefined) {
    throw new Error('Missing thread row')
  }

  return row
}

test('workspace state projection tracks backfill, live appends, external writes, and deletes', async () => {
  const observed = await Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-ws-state-' })
    const filename = join(directory, 'threads.sqlite')

    {
      using seed = new Database(filename)

      seed.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE threads (
          id TEXT PRIMARY KEY, cwd TEXT, model TEXT, thinking TEXT, read_sequence INTEGER NOT NULL DEFAULT 0
        ) WITHOUT ROWID;
        CREATE TABLE thread_events (
          thread_id TEXT, sequence INTEGER, payload TEXT, recorded_at INTEGER, PRIMARY KEY (thread_id, sequence)
        ) WITHOUT ROWID;
      `)

      seed.run("INSERT INTO threads VALUES ('t1', '/proj', 'gpt-6.2-sol', 'medium', 0)")

      seed.run("INSERT INTO threads VALUES ('t2', '/proj', 'gpt-6.2-sol', 'medium', 0)")

      seed.run('INSERT INTO thread_events VALUES (?, ?, ?, ?)', [
        't2',
        1,
        JSON.stringify({ _tag: 'InputAccepted', runId: 'run-bad' }),
        100,
      ])

      seed.run('INSERT INTO thread_events VALUES (?, ?, ?, ?)', [
        't2',
        2,
        JSON.stringify({ _tag: 'RunEnded', runId: 'run-bad' }),
        110,
      ])

      seed.run('INSERT INTO thread_events VALUES (?, ?, ?, ?)', [
        't1',
        1,
        JSON.stringify({
          _tag: 'InputQueued',
          inputId: 'in-1',
          text: 'Initial prompt',
          delivery: 'Interrupt',
          attachments: [],
          mentions: [],
        }),
        100,
      ])

      seed.run('INSERT INTO thread_events VALUES (?, ?, ?, ?)', [
        't1',
        2,
        JSON.stringify({ _tag: 'InputAccepted', inputId: 'in-1', runId: 'run-1' }),
        110,
      ])

      seed.run('INSERT INTO thread_events VALUES (?, ?, ?, ?)', [
        't1',
        3,
        JSON.stringify({ _tag: 'RunEnded', runId: 'run-1' }),
        120,
      ])
    }

    return yield* Effect.gen(function* () {
      const store = yield* ThreadStore
      const database = yield* serverDatabase(filename)

      if (database === undefined) {
        return yield* Effect.die('Missing server database')
      }

      const initial = yield* database.workspaceSnapshot()
      const cached = yield* database.workspaceSnapshot()

      yield* store.appendBatch(ThreadId.make('t1'), [
        { _tag: 'InputAccepted', inputId: InputId.make('in-2'), runId: RunId.make('run-2') },
      ])

      const whileActive = firstRow(yield* database.workspaceSnapshot())

      yield* store.append(ThreadId.make('t1'), { _tag: 'RunEnded', runId: RunId.make('run-2') })

      const afterEnd = firstRow(yield* database.workspaceSnapshot())

      yield* store.appendBatch(ThreadId.make('t1'), [
        { _tag: 'InputAccepted', inputId: InputId.make('in-3'), runId: RunId.make('run-3') },
        {
          _tag: 'RunEnded',
          runId: RunId.make('run-3'),
          failure: { reason: 'ProviderFailed', message: 'boom' },
        },
      ])

      const afterFailedEnd = firstRow(yield* database.workspaceSnapshot())

      yield* store.appendBatch(ThreadId.make('t1'), [
        { _tag: 'InputAccepted', inputId: InputId.make('in-4'), runId: RunId.make('run-4') },
        { _tag: 'RunEnded', runId: RunId.make('run-4') },
      ])

      const afterRecoveredEnd = firstRow(yield* database.workspaceSnapshot())

      using external = new Database(filename)

      external.run("UPDATE threads SET read_sequence = 9 WHERE id = 't1'")

      const afterExternal = firstRow(yield* database.workspaceSnapshot())

      external.run("DELETE FROM thread_events WHERE thread_id = 't1' AND sequence = 9")

      const afterDelete = firstRow(yield* database.workspaceSnapshot())
      const openTasks = yield* readOpenTaskRuns(filename)

      return {
        sameReference: initial === cached,
        initial: firstRow(initial),
        missingFieldKind: initial?.rows.find((row) => row.id === 't2')?.settledKind,
        whileActive: whileActive.settledKind,
        afterEnd: {
          settledKind: afterEnd.settledKind,
          completedSequence: afterEnd.completedSequence,
          title: afterEnd.title,
        },
        afterFailedEndKind: afterFailedEnd.settledKind,
        afterRecoveredEnd: {
          settledKind: afterRecoveredEnd.settledKind,
          completedSequence: afterRecoveredEnd.completedSequence,
          runStartedAt: afterRecoveredEnd.runStartedAt,
        },
        afterExternalReadSeq: afterExternal.readSequence,
        afterDeleteKind: afterDelete.settledKind,
        openTasks,
      }
    }).pipe(
      Effect.provide(ThreadStore.sqlite(filename)),
      Effect.provide(threadDatabaseWorkers(filename)),
    )
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise)

  expect(observed.sameReference).toBe(true)

  expect(observed.missingFieldKind).toBe('Active')

  expect(observed.initial).toMatchObject({
    id: 't1',
    title: 'Initial prompt',
    lastActivityAt: 120,
    settledKind: 'Done',
    completedSequence: 3,
    runStartedAt: 110,
  })

  expect(observed.whileActive).toBe('Active')

  expect(observed.afterEnd).toEqual({
    settledKind: 'Done',
    completedSequence: 5,
    title: 'Initial prompt',
  })

  expect(observed.afterFailedEndKind).toBe('Active')

  expect(observed.afterRecoveredEnd).toEqual({
    settledKind: 'Done',
    completedSequence: 9,
    runStartedAt: expect.any(Number),
  })

  expect(observed.afterExternalReadSeq).toBe(9)

  expect(observed.afterDeleteKind).toBe('Active')

  expect(observed.openTasks).toEqual([])
})

test('reopening compatible workspace triggers keeps the resume cursor and tracks new events', () =>
  Effect.gen(function* () {
    const filename = yield* seedCatalog

    const previous = yield* Effect.gen(function* () {
      const database = yield* serverDatabase(filename)

      if (!database) {
        return yield* Effect.die('Missing server database')
      }

      const sql = database.writer.sql

      for (const name of workspaceStateTriggers) {
        yield* sql`DROP TRIGGER ${sql(name)}`
      }

      for (const statement of workspaceTriggerStatements(sql, 'Previous')) {
        yield* statement
      }

      for (const trigger of previousTaskTriggers) {
        yield* sql`DROP TRIGGER ${sql(trigger.name)}`

        yield* sql.unsafe(trigger.sql)
      }

      yield* sql`CREATE INDEX thread_events_activity_time ON thread_events (thread_id, sequence, recorded_at)`

      yield* installWorkspaceJournal(sql)

      yield* sql`INSERT INTO thread_events (thread_id, sequence, payload, recorded_at) VALUES ('live', 1, '{"_tag":"InputQueued","inputId":"a","text":"First"}', 10)`

      const [cursor] =
        yield* sql<WorkspaceCheckpoint>`SELECT epoch, (SELECT max(sequence) FROM workspace_changes) AS sequence FROM workspace_change_cursor`

      return cursor ?? (yield* Effect.die('Missing workspace cursor'))
    }).pipe(
      Effect.provide(ThreadStore.sqlite(filename)),
      Effect.provide(threadDatabaseWorkers(filename)),
    )

    yield* open(filename, (read, db) =>
      Effect.gen(function* () {
        expect(yield* read(previous)).toEqual({ cursor: previous, changes: [] })

        const definitions = db
          .query(`SELECT sql FROM sqlite_schema WHERE type = 'trigger'
            AND (name GLOB 'thread_open_task_*' OR name GLOB 'thread_workspace_state_*')
            ORDER BY name`)
          .values()
          .flat()
          .join('\n')

        expect(Bun.SHA256.hash(definitions, 'hex')).toBe(
          'e7d26c1ffaa99636a3092dde40830b6073350599df1e33edcd8e4bd42c552933',
        )

        const state = db.query(`
          SELECT derived_title, settled_kind, completed_sequence, run_started_at
          FROM thread_workspace_state WHERE thread_id = 'live'
        `)

        db.exec(`INSERT INTO thread_events (thread_id, sequence, payload, recorded_at) VALUES
          ('live', 2, '{"_tag":"InputAccepted","inputId":"a","runId":"one"}', 20),
          ('live', 3, '{"_tag":"InputAccepted","runId":"one"}', 30),
          ('live', 4, '{"_tag":"RunEnded","runId":"one"}', 40)`)

        expect(state.values()).toEqual([['First', 'Active', null, 20]])

        const tasks = db.query('SELECT thread_id FROM thread_open_task_runs')

        db.exec(`INSERT INTO thread_events (thread_id, sequence, payload, recorded_at) VALUES
          ('live', 5, '{"_tag":"InputQueued","inputId":"b","text":"Second"}', 50),
          ('live', 6, '{"_tag":"InputAccepted","inputId":"b","runId":"two"}', 60),
          ('live', 7, '{"_tag":"TaskDelegated","runId":"two","toolCallId":"call","worker":"worker","task":"read"}', 63)`)

        expect(tasks.values()).toEqual([['live']])

        db.run(
          `INSERT INTO thread_events (thread_id, sequence, payload, recorded_at) VALUES ('live', 8, '{"_tag":"RunEnded","runId":"two"}', 70)`,
        )

        expect(tasks.values()).toEqual([])
        expect(state.values()).toEqual([['First', 'Done', 8, 60]])

        expect(yield* read(previous)).toEqual({
          cursor: { epoch: previous.epoch, sequence: 8 },
          changes: [{ kind: 'Thread', id: 'live' }],
        })
      }),
    )
  }).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  ))

test('isolates projection revisions across external commits, rolls back cleanly and distrusts incomplete triggers', async () => {
  const observed = await Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const filename = join(yield* fs.makeTempDirectoryScoped(), 'threads.sqlite')
    using external = new Database(filename)

    external.exec(`
      CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, model TEXT, thinking TEXT, read_sequence INTEGER);
      CREATE TABLE thread_starts (id TEXT PRIMARY KEY, request TEXT, started_at INTEGER, failure TEXT);
      CREATE TABLE projects (path TEXT PRIMARY KEY, name TEXT);
      CREATE TABLE quota (remaining INTEGER);
      INSERT INTO projects VALUES ('/repo', 'Original');
      INSERT INTO threads VALUES ('one', '/repo', 'gpt-6.2-sol', 'medium', 0);
    `)

    return yield* Effect.gen(function* () {
      const database = yield* serverDatabase(filename)

      if (!database) {
        return yield* Effect.die('Missing database')
      }

      const snapshot = database.workspaceSnapshot()
      const initial = yield* snapshot

      external.exec(`
        BEGIN;
        UPDATE threads SET read_sequence = 99;
        ROLLBACK;
        INSERT INTO quota VALUES (1);
      `)

      const unrelated = yield* snapshot

      external.exec("UPDATE projects SET name = 'Renamed'")

      const project = firstRow(yield* snapshot).projectName

      external.exec("INSERT INTO thread_starts VALUES ('one', '{}', 1, NULL)")

      const started = yield* snapshot

      external.exec('DELETE FROM thread_starts; UPDATE threads SET read_sequence = 7')

      const read = firstRow(yield* snapshot).readSequence

      external.run('DROP TRIGGER IF EXISTS workspace_change_threads_update')

      yield* snapshot

      external.run('UPDATE threads SET read_sequence = 8')

      const fallback = firstRow(yield* snapshot).readSequence
      const tasks = yield* database.taskProgress(null)

      external.run('INSERT INTO quota VALUES (2)')

      const independent = tasks !== null && tasks === (yield* database.taskProgress(null))

      external.run(
        'CREATE TRIGGER workspace_change_threads_update AFTER UPDATE ON threads BEGIN SELECT 1; END',
      )

      yield* snapshot

      external.run('UPDATE threads SET read_sequence = 9')

      return {
        reused: initial === unrelated,
        project,
        starts: started?.starts.map(({ id }) => id),
        hidden: started?.rows.length,
        read,
        independent,
        fallback,
        replaced: firstRow(yield* snapshot).readSequence,
      }
    }).pipe(
      Effect.provide(ThreadStore.sqlite(filename)),
      Effect.provide(threadDatabaseWorkers(filename)),
    )
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise)

  expect(observed).toEqual({
    reused: true,
    project: 'Renamed',
    starts: ['one'],
    hidden: 0,
    read: 7,
    independent: true,
    fallback: 8,
    replaced: 9,
  })
})

test('external edits to ordinary events advance only the affected open coordinator revision', async () => {
  const observed = await Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const filename = join(yield* fs.makeTempDirectoryScoped(), 'threads.sqlite')

    return yield* Effect.gen(function* () {
      using other = new Database(filename)
      const database = yield* serverDatabase(filename)

      if (!database) {
        return yield* Effect.die('Missing database')
      }

      const read = database.taskProgress(null)

      other.run(
        `INSERT INTO thread_events (thread_id, sequence, payload, recorded_at) VALUES ('parent', 1, '{"_tag":"TaskAsked"}', 1)`,
      )

      const first = yield* read

      other.run(
        `INSERT INTO thread_events (thread_id, sequence, payload, recorded_at) VALUES ('worker', 1, '{"_tag":"InputWithdrawn"}', 2)`,
      )

      const unrelated = yield* read

      other.run(
        `INSERT INTO thread_events (thread_id, sequence, payload, recorded_at) VALUES ('parent', 2, '{"_tag":"InputWithdrawn"}', 3)`,
      )

      const next = yield* read

      other.run("UPDATE thread_events SET thread_id = 'other' WHERE sequence = 2")

      const moved = yield* read

      other.run("UPDATE thread_events SET thread_id = 'parent' WHERE sequence = 2")

      const returned = yield* read

      other.run("DELETE FROM thread_events WHERE thread_id = 'parent'")

      return { first, reused: first === unrelated, next, moved, returned, deleted: yield* read }
    }).pipe(
      Effect.provide(ThreadStore.sqlite(filename)),
      Effect.provide(threadDatabaseWorkers(filename)),
    )
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise)

  const threadId = ThreadId.make('parent')

  expect(observed).toEqual({
    first: [{ threadId, sequence: 1 }],
    reused: true,
    next: [{ threadId, sequence: 2 }],
    moved: [{ threadId, sequence: 1 }],
    returned: [{ threadId, sequence: 2 }],
    deleted: [],
  })
})

test('large workspace payloads are delivered intact without retaining them as the next reader base', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const filename = join(yield* fs.makeTempDirectoryScoped(), 'oversize.sqlite')
    using external = new Database(filename)

    external.exec(`
      CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, model TEXT, thinking TEXT, read_sequence INTEGER);
      CREATE TABLE thread_starts (id TEXT PRIMARY KEY, request TEXT, started_at INTEGER, failure TEXT);
      INSERT INTO threads VALUES ('one', '/repo', 'model', 'medium', 0);
    `)

    yield* Effect.gen(function* () {
      const database = yield* serverDatabase(filename)

      if (!database) {
        return yield* Effect.die('Missing database')
      }

      yield* database.reader.reserve

      const read = database.workspaceSnapshot()
      const small = yield* read

      expect(yield* read).toBe(small)

      external.run("INSERT INTO thread_starts VALUES ('large', ?, 1, NULL)", [
        'x'.repeat(4 * 1024 * 1024),
      ])

      const large = yield* read
      const next = yield* read

      expect(large?.starts[0]?.request.length).toBe(4_194_304)
      expect(next?.starts[0]?.request.length).toBe(4_194_304)
      expect(next === large).toBe(false)

      external.exec('DELETE FROM thread_starts')

      const smaller = yield* read

      expect(smaller?.starts).toEqual([])
      expect(yield* read).toBe(smaller)
    }).pipe(
      Effect.scoped,
      Effect.provide(ThreadStore.sqlite(filename)),
      Effect.provide(threadDatabaseWorkers(filename)),
    )
  }).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('15 seconds'),
    Effect.runPromise,
  ))

test('unfiltered open tasks above one MiB arrive intact without reuse until the result shrinks', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const filename = join(yield* fs.makeTempDirectoryScoped(), 'tasks.sqlite')

    yield* Effect.gen(function* () {
      const database = yield* serverDatabase(filename)

      if (!database) {
        return yield* Effect.die('Missing database')
      }

      yield* database.reader.reserve

      using external = new Database(filename)
      const large = ThreadId.make('z'.repeat(540_000))

      external.run(
        `INSERT INTO thread_events (thread_id, sequence, payload, recorded_at) VALUES
        ('one', 1, '{"_tag":"TaskAsked"}', 1),
        (?, 2, '{"_tag":"TaskAsked"}', 2)`,
        [large],
      )

      const read = database.taskProgress(null)
      const first = yield* read
      const next = yield* read
      const one = { threadId: ThreadId.make('one'), sequence: 1 }

      expect(first).toEqual([one, { threadId: large, sequence: 2 }])
      expect(next).toEqual(first)
      expect(next === first).toBe(false)

      external.run('DELETE FROM thread_events WHERE sequence = 2')

      const smaller = yield* read

      expect(smaller).toEqual([one])
      expect(yield* read).toBe(smaller)
    }).pipe(
      Effect.scoped,
      Effect.provide(ThreadStore.sqlite(filename)),
      Effect.provide(threadDatabaseWorkers(filename)),
    )
  }).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  ))
