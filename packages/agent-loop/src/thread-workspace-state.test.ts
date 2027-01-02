import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import type { WorkspaceCheckpoint } from '@harness/contracts/workspace-sync'
import { Effect, FileSystem } from 'effect'

import { serverDatabase, threadDatabaseWorkers } from './thread-database.ts'
import type { WorkspaceSnapshotData } from './thread-database.ts'
import { readOpenTaskRuns, ThreadStore } from './thread-store.ts'
import { workspaceStateTriggers, workspaceTriggerStatements } from './thread-workspace-state.ts'
import { workspaceCatalogTables } from './workspace-catalog.fixture.ts'
import { open, withCatalog } from './workspace-change-journal.fixture.ts'
import { installWorkspaceJournal } from './workspace-change-journal.ts'

const definitionsSql = `SELECT sql FROM sqlite_schema WHERE type = 'trigger'
  AND name GLOB 'thread_workspace_state_*' ORDER BY name`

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
        ${workspaceCatalogTables}
        CREATE TABLE thread_events (
          thread_id TEXT, sequence INTEGER, payload TEXT, recorded_at INTEGER, PRIMARY KEY (thread_id, sequence)
        ) WITHOUT ROWID;
        INSERT INTO threads (id, cwd, model, thinking) VALUES
          ('t1', '/proj', 'gpt-6.2-sol', 'medium'), ('t2', '/proj', 'gpt-6.2-sol', 'medium');
        INSERT INTO thread_events VALUES
          ('t2', 1, '{"_tag":"InputAccepted","runId":"run-bad"}', 100),
          ('t2', 2, '{"_tag":"RunEnded","runId":"run-bad"}', 110),
          ('t1', 1, '{"_tag":"InputQueued","inputId":"in-1","text":"Initial prompt","delivery":"Interrupt","attachments":[],"mentions":[]}', 100),
          ('t1', 2, '{"_tag":"InputAccepted","inputId":"in-1","runId":"run-1"}', 110),
          ('t1', 3, '{"_tag":"RunEnded","runId":"run-1"}', 120);
      `)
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

test.each([
  ['Previous', '54337b7ba1e25f23a69a4046ce485321ef4e66d958d01d5c4cb7232d77d8c815'],
  ['Released', '1bbb72f5c3d9d991d75c777e7454bae5ed59a885e9ad7c8e866f92830c769c81'],
] as const)(
  'a database with %s triggers gets the current ones and keeps its state',
  (version, hash) =>
    withCatalog((filename) =>
      Effect.gen(function* () {
        const previous = yield* Effect.gen(function* () {
          const database = yield* serverDatabase(filename)

          if (!database) {
            return yield* Effect.die('Missing server database')
          }

          const sql = database.writer.sql

          for (const name of workspaceStateTriggers) {
            yield* sql`DROP TRIGGER ${sql(name)}`
          }

          for (const statement of workspaceTriggerStatements(sql, version)) {
            yield* statement
          }

          yield* sql`CREATE INDEX thread_events_activity_time ON thread_events (thread_id, sequence, recorded_at)`

          yield* installWorkspaceJournal(sql)

          yield* sql`INSERT INTO thread_events (thread_id, sequence, payload, recorded_at) VALUES ('live', 1, '{"_tag":"InputQueued","inputId":"a","text":"First"}', 10)`

          yield* sql`UPDATE thread_workspace_state SET last_activity_at = 7 WHERE thread_id = 'live'`

          expect(
            Bun.SHA256.hash(
              (yield* sql.unsafe<{ sql: string }>(definitionsSql)).map((row) => row.sql).join('\n'),
              'hex',
            ),
          ).toBe(hash)

          const [cursor] =
            yield* sql<WorkspaceCheckpoint>`SELECT epoch, (SELECT max(sequence) FROM workspace_changes) AS sequence FROM workspace_change_cursor`

          return cursor ?? (yield* Effect.die('Missing workspace cursor'))
        }).pipe(
          Effect.provide(ThreadStore.sqlite(filename)),
          Effect.provide(threadDatabaseWorkers(filename)),
        )

        yield* open(filename, (read, db) =>
          Effect.gen(function* () {
            expect(
              Bun.SHA256.hash(db.query(definitionsSql).values().flat().join('\n'), 'hex'),
            ).toBe('9f37e3bd21a09c4a721b34db482c3ac238ea5e828c71b3a06ad439fcc07b66c9')

            expect(
              db.query('SELECT last_activity_at FROM thread_workspace_state').values(),
            ).toEqual([[7]])

            const updated = (yield* read())?.cursor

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

            expect(updated?.epoch).not.toBe(previous.epoch)

            expect(yield* read(updated)).toMatchObject({
              changes: [{ kind: 'Thread', id: 'live' }],
            })

            db.run(
              `INSERT INTO thread_events (thread_id, sequence, payload, recorded_at) VALUES ('live', 9, '{"_tag":"RunCancelled","runId":"two","afterEnd":true}', 80)`,
            )

            expect(state.values()).toEqual([['First', 'Done', 8, 60]])
          }),
        )
      }),
    ),
)

test('a result that an older version hid after a stop returns with the current triggers', () =>
  withCatalog((filename) =>
    Effect.gen(function* () {
      const state =
        'SELECT settled_kind, completed_sequence, last_sequence FROM thread_workspace_state'

      yield* open(filename, (_, db) =>
        Effect.gen(function* () {
          const { writer } = yield* Effect.fromNullishOr(yield* serverDatabase(filename))

          for (const name of workspaceStateTriggers) {
            db.exec('DROP TRIGGER ' + name)
          }

          for (const statement of workspaceTriggerStatements(writer.sql, 'Released')) {
            db.exec(statement.compile()[0])
          }

          db.exec(`INSERT INTO thread_events (thread_id, sequence, payload, recorded_at) VALUES
            ('live', 1, '{"_tag":"InputAccepted","inputId":"a","runId":"one"}', 20),
            ('live', 2, '{"_tag":"RunEnded","runId":"one"}', 30),
            ('live', 3, '{"_tag":"RunCancelled","runId":"one","afterEnd":true}', 40)`)

          expect(db.query(state).values()).toEqual([['Idle', null, 3]])
        }).pipe(Effect.orDie),
      )

      yield* open(filename, (_, db) =>
        Effect.sync(() => {
          expect(db.query(state).values()).toEqual([['Done', 2, 3]])
        }),
      )
    }),
  ))

test('isolates projection revisions across external commits, rolls back cleanly and distrusts incomplete triggers', async () => {
  const observed = await Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const filename = join(yield* fs.makeTempDirectoryScoped(), 'threads.sqlite')
    using external = new Database(filename)

    external.exec(`
      ${workspaceCatalogTables}
      CREATE TABLE quota (remaining INTEGER);
      INSERT INTO projects (path, name) VALUES ('/repo', 'Original');
      INSERT INTO threads (id, cwd, model, thinking) VALUES ('one', '/repo', 'gpt-6.2-sol', 'medium');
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

      external.exec("INSERT INTO thread_starts (id, request, started_at) VALUES ('one', '{}', 1)")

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
