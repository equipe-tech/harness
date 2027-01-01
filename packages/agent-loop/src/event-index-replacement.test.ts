import { Database } from 'bun:sqlite'
import { beforeAll, expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { ThreadId } from '@harness/contracts/ids'
import { Effect, FileSystem } from 'effect'

import { openEventDatabase } from './event-schema.ts'
import { replacedTaskTriggers } from './open-task-runs.ts'
import { ReadSavedHistory } from './schema-update.ts'
import { threadDatabaseWorkers } from './thread-database.ts'
import { readOpenTaskRuns, readTaskProgress, ThreadStore } from './thread-store.ts'
import {
  open as openCatalog,
  requiredDatabase,
  withCatalog,
} from './workspace-change-journal.fixture.ts'
import { installWorkspaceJournal } from './workspace-change-journal.ts'

const currentIndexes = [
  'thread_events_cell_lifecycle_case',
  'thread_events_delivery_settled_case',
  'thread_events_worker_progress_case',
]

const earlierIndexes = `
  CREATE INDEX thread_events_delivery_settled ON thread_events (thread_id, sequence)
    WHERE CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag')
      IN ('InputWithdrawn', 'ThreadRequestClosed', 'ThreadNotificationSkipped') END;
  CREATE INDEX thread_events_worker_progress
    ON thread_events (thread_id, sequence, json_extract(payload, '$._tag'), payload)
    WHERE CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag')
      IN ('TaskDelegated', 'WorkerMessaged', 'TaskAsked', 'TaskFinished', 'QuestionAsked',
        'RunEnded', 'RunCancelled', 'RunPaused') END;
  CREATE INDEX thread_events_cell_lifecycle ON thread_events
    (thread_id, json_extract(payload, '$.runId'), COALESCE(json_extract(payload, '$.cellId'), ''))
    WHERE CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag')
      IN ('CellStarted', 'CellEnded', 'RunCancelled', 'RunEnded') END;
`

const unknownTriggers = [
  {
    name: 'thread_open_task_insert',
    sql: 'CREATE TRIGGER thread_open_task_insert AFTER INSERT ON thread_events BEGIN SELECT 1; END',
  },
]

const recordedTasks = [{ threadId: ThreadId.make('open'), sequence: 2 }]
const projectedTasks = [...recordedTasks, { threadId: ThreadId.make('projected'), sequence: 1 }]

const events = [
  ['closed', 1, '{"_tag":"TaskDelegated"}'],
  ['closed', 2, '{"_tag":"RunEnded","runId":"run"}'],
  ['odd', 1, 'not json'],
  ['odd', 2, '{}'],
  ['odd', 3, '{"_tag":7}'],
  ['open', 1, '{"_tag":"TaskAsked"}'],
  ['open', 2, '{"_tag":"InputWithdrawn","inputId":"input"}'],
]

const withOpenDatabase = <A>(filename: string, use: () => A) =>
  openEventDatabase(filename).pipe(
    Effect.map(use),
    Effect.provide(threadDatabaseWorkers(filename)),
    Effect.scoped,
  )

const inspect = (db: Database) => ({
  schema: db.query('PRAGMA schema_version').values(),
  indexes: db
    .query(
      `SELECT name FROM sqlite_schema WHERE type = 'index' AND (name GLOB '*_cell_lifecycle*'
        OR name GLOB '*_delivery_settled*' OR name GLOB '*_worker_progress*') ORDER BY name`,
    )
    .values()
    .flat(),
  triggers: db
    .query("SELECT sql FROM sqlite_schema WHERE name GLOB 'thread_open_task_*' ORDER BY name")
    .values(),
  events: db.query('SELECT thread_id, sequence, payload FROM thread_events').values(),
  tasks: db.query('SELECT thread_id FROM thread_open_task_runs').values().flat(),
})

const saveEvents = (db: Database) => {
  const insert = db.query(
    'INSERT INTO thread_events (thread_id, sequence, payload) VALUES (?, ?, ?)',
  )

  for (const event of events) {
    insert.run(...event)
  }
}

const restoreEarlier = (
  db: Database,
  taskTriggers: (typeof replacedTaskTriggers)[number],
  dropped: ReadonlyArray<string>,
) => {
  saveEvents(db)

  for (const { name, sql } of taskTriggers) {
    db.run(`DROP TRIGGER ${name}`)

    db.run(sql)
  }

  for (const name of dropped) {
    db.run(`DROP INDEX ${name}`)
  }

  db.exec(earlierIndexes)

  db.run("INSERT INTO thread_open_task_runs VALUES ('projected')")
}

const upgrade = Effect.fnUntraced(function* (
  filename: string,
  taskTriggers: (typeof replacedTaskTriggers)[number],
  dropped: ReadonlyArray<string>,
) {
  using db = new Database(filename)

  const snapshot = () => withOpenDatabase(filename, () => inspect(db))
  const { triggers } = yield* snapshot()

  restoreEarlier(db, taskTriggers, dropped)

  db.run(`CREATE TRIGGER stop_update BEFORE INSERT ON thread_projection_revisions
    BEGIN SELECT RAISE(ABORT, 'stopped'); END`)

  const saved = inspect(db)
  const attempt = yield* Effect.result(snapshot())
  const stopped = inspect(db)

  db.run('DROP TRIGGER stop_update')

  const upgraded = yield* snapshot()
  const reopened = yield* snapshot()

  return { attempt, triggers, saved, stopped, upgraded, reopened }
})

const upgradeInline = Effect.fnUntraced(function* (filename: string) {
  using db = new Database(filename)

  yield* withOpenDatabase(filename, () => db.exec(earlierIndexes))

  yield* Effect.scoped(openEventDatabase(filename))

  return inspect(db).indexes
})

const saveEarlier = (db: Database) => {
  db.run(`CREATE TABLE thread_events (thread_id TEXT NOT NULL,
    sequence INTEGER NOT NULL CHECK (sequence > 0), payload TEXT NOT NULL, recorded_at INTEGER,
    output_zstd BLOB, PRIMARY KEY (thread_id, sequence)) WITHOUT ROWID`)

  db.exec(earlierIndexes)

  saveEvents(db)
}

const readEarlier = Effect.fnUntraced(function* (filename: string) {
  using db = new Database(filename)

  saveEarlier(db)

  return yield* readOpenTaskRuns(filename).pipe(Effect.provide(threadDatabaseWorkers(filename)))
})

const temporaryTables = (saved: Database) => {
  const definition = saved.query<{ readonly sql: string }, [string]>(
    'SELECT sql FROM sqlite_schema WHERE name = ?',
  )

  return currentIndexes.map((index) => {
    using db = new Database(':memory:')

    for (const name of ['thread_events', index]) {
      db.run(definition.get(name)?.sql ?? '')
    }

    return db
      .query<{ readonly opcode: string }, []>(
        "EXPLAIN INSERT INTO thread_events (thread_id, sequence, payload) VALUES ('id', 1, '{}')",
      )
      .all()
      .filter(({ opcode }) => opcode === 'OpenEphemeral').length
  })
}

const scenario = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped()
  const temporary = join(directory, 'temporary.sqlite')

  return yield* Effect.all(
    {
      upgrades: Effect.forEach(replacedTaskTriggers, (triggers, version) =>
        upgrade(join(directory, `upgrade-${version}.sqlite`), triggers, currentIndexes),
      ),
      both: upgrade(join(directory, 'both.sqlite'), [], []),
      inline: upgradeInline(join(directory, 'inline.sqlite')),
      earlier: readEarlier(join(directory, 'earlier.sqlite')),
      temporary: withOpenDatabase(temporary, () => {
        using saved = new Database(temporary)

        return temporaryTables(saved)
      }),
    },
    { concurrency: 'unbounded' },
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

test('recognizes the task triggers that earlier versions saved', () => {
  expect(
    replacedTaskTriggers.map((triggers) =>
      Bun.SHA256.hash(
        triggers
          .toSorted((left, right) => left.name.localeCompare(right.name))
          .map(({ sql }) => sql)
          .join('\n'),
        'hex',
      ),
    ),
  ).toEqual([
    '70a3e008b32168edd6fae97d377b8263ddc3568815dd6969de0cb14f858be482',
    '8da3adc6df079291cb876c4a348db58891021df78f83c4b0cc4c9fac5122ee60',
  ])
})

test('an upgrade replaces the earlier indexes and keeps events and projected tasks', () => {
  for (const { triggers, upgraded, reopened } of [...observed.upgrades, observed.both]) {
    expect(upgraded).toEqual({
      schema: upgraded.schema,
      indexes: currentIndexes,
      triggers,
      events,
      tasks: ['open', 'projected'],
    })

    expect(reopened).toEqual(upgraded)
  }
})

test('an upgrade outside the server also removes indexes that an earlier version added back', () => {
  expect(observed.inline).toEqual(currentIndexes)
})

test('a failed upgrade leaves the earlier schema for the next open', () => {
  for (const { attempt, saved, stopped } of [...observed.upgrades, observed.both]) {
    expect(attempt).toMatchObject({
      _tag: 'Failure',
      failure: { reason: { cause: { code: 'SQLITE_CONSTRAINT_TRIGGER' } } },
    })

    expect(stopped).toEqual(saved)
  }
})

test('a database with only the earlier indexes still reports its open tasks', () => {
  expect(observed.earlier).toEqual([{ threadId: ThreadId.make('open'), sequence: 2 }])
})

test('a database that cannot upgrade still reports the progress of one worker', () =>
  withCatalog((filename) =>
    Effect.gen(function* () {
      using db = new Database(filename)

      saveEarlier(db)

      db.run(`INSERT INTO thread_events (thread_id, sequence, payload) VALUES
        ('worker', 1, '{"_tag":"QuestionAsked"}'),
        ('worker', 2, '{"_tag":"InputWithdrawn","inputId":"input"}')`)

      const progress = yield* Effect.gen(function* () {
        const database = yield* requiredDatabase(filename)

        yield* database.writer.sql`PRAGMA query_only = ON`

        return yield* readTaskProgress(filename, [ThreadId.make('worker')])
      }).pipe(Effect.provide(threadDatabaseWorkers(filename)))

      expect(progress).toEqual([{ threadId: ThreadId.make('worker'), sequence: 1 }])

      expect(
        db.query("SELECT name FROM sqlite_schema WHERE type = 'index' ORDER BY name").values(),
      ).toEqual([
        ['thread_events_cell_lifecycle'],
        ['thread_events_delivery_settled'],
        ['thread_events_worker_progress'],
      ])
    }),
  ))

const earlierTasks = Effect.fnUntraced(function* (
  filename: string,
  db: Database,
  triggers: (typeof replacedTaskTriggers)[number],
) {
  yield* withOpenDatabase(filename, () => restoreEarlier(db, triggers, currentIndexes))

  db.run(`INSERT INTO thread_events (thread_id, sequence, payload)
    VALUES ('projected', 1, '{"_tag":"InputWithdrawn","inputId":"input"}')`)

  return inspect(db)
})

test.each([
  {
    saved: 'the latest earlier triggers',
    triggers: replacedTaskTriggers[0],
    tasks: projectedTasks,
  },
  {
    saved: 'the oldest earlier triggers',
    triggers: replacedTaskTriggers[1],
    tasks: projectedTasks,
  },
  { saved: 'the current triggers', triggers: [], tasks: projectedTasks },
  { saved: 'an unknown trigger', triggers: unknownTriggers, tasks: recordedTasks },
])(
  'a database that cannot upgrade lists open tasks from its projection only when complete: $saved',
  ({ triggers, tasks }) =>
    withCatalog((filename) =>
      Effect.gen(function* () {
        using db = new Database(filename)

        const saved = yield* earlierTasks(filename, db, triggers ?? [])

        const read = yield* Effect.gen(function* () {
          const database = yield* requiredDatabase(filename)

          yield* database.writer.sql`PRAGMA query_only = ON`

          return {
            open: yield* readOpenTaskRuns(filename),
            filtered: yield* readTaskProgress(filename, [
              ThreadId.make('open'),
              ThreadId.make('projected'),
            ]),
          }
        }).pipe(Effect.provide(threadDatabaseWorkers(filename)))

        expect(read).toEqual({
          open: tasks,
          filtered: [{ threadId: ThreadId.make('open'), sequence: 1 }],
        })

        expect(inspect(db)).toEqual(saved)
      }),
    ),
)

test('compatible task reads skip migration until the store opens for writing', () =>
  withCatalog((filename) =>
    Effect.gen(function* () {
      using db = new Database(filename)

      const saved = yield* earlierTasks(filename, db, replacedTaskTriggers[0] ?? [])
      const worker = ThreadId.make('open')

      const reads = Effect.gen(function* () {
        expect(yield* readOpenTaskRuns(filename)).toEqual(projectedTasks)

        expect(yield* readTaskProgress(filename, [worker])).toEqual([
          { threadId: worker, sequence: 1 },
        ])
      })

      yield* reads

      expect(inspect(db)).toEqual(saved)

      const warmed: Array<string> = []

      yield* Effect.gen(function* () {
        const database = yield* requiredDatabase(filename)

        yield* database.writer.sql`PRAGMA query_only = ON`

        yield* reads

        yield* reads

        expect(warmed).toEqual([])
        expect(inspect(db)).toEqual(saved)

        yield* database.writer.sql`PRAGMA query_only = OFF`

        yield* openEventDatabase(filename)

        expect(warmed).toHaveLength(1)
        expect(inspect(db).indexes).toEqual(currentIndexes)

        yield* reads
      }).pipe(
        Effect.provide(threadDatabaseWorkers(filename)),
        Effect.provideService(ReadSavedHistory, (file) =>
          Effect.sync(() => {
            warmed.push(file)
          }),
        ),
      )
    }),
  ))

test('removing earlier indexes ends the saved workspace cursor and starts one that resumes', () =>
  withCatalog((filename) =>
    Effect.gen(function* () {
      const previous = yield* Effect.gen(function* () {
        const database = yield* requiredDatabase(filename)

        using db = new Database(filename)

        db.exec(earlierIndexes)

        yield* installWorkspaceJournal(database.writer.sql)

        const saved = yield* database.workspaceChanges()

        return saved?.cursor ?? (yield* Effect.die('Missing workspace cursor'))
      }).pipe(
        Effect.provide(ThreadStore.sqlite(filename)),
        Effect.provide(threadDatabaseWorkers(filename)),
      )

      yield* openCatalog(filename, (read, db) =>
        Effect.gen(function* () {
          const reset = yield* read(previous)

          if (!reset) {
            return yield* Effect.die('Missing workspace cursor')
          }

          expect(inspect(db).indexes).toEqual(currentIndexes)

          expect(reset).toEqual({
            cursor: { epoch: expect.any(String), sequence: 0 },
            changes: null,
          })

          expect(reset.cursor.epoch).not.toBe(previous.epoch)
          expect(yield* read(reset.cursor)).toEqual({ cursor: reset.cursor, changes: [] })
        }),
      )
    }),
  ))

test('an append builds no temporary table to check the replaced indexes', () => {
  expect(observed.temporary).toEqual([0, 0, 0])
})
