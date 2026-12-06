import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { ThreadId } from '@harness/contracts/ids'
import { Effect, FileSystem, Layer } from 'effect'

import { ThreadCatalog, threadCatalogLayer } from './thread-runtime.ts'

test('reads an up-to-date catalog while another connection holds the write lock', async () => {
  const projects = await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-catalog-' })
      const filename = join(directory, 'threads.sqlite')
      const catalog = threadCatalogLayer(filename)

      yield* ThreadCatalog.use((threads) => threads.addProject('/saved-project')).pipe(
        Effect.provide(catalog),
      )

      using writer = new Database(filename)

      writer.run('BEGIN IMMEDIATE')

      return yield* ThreadCatalog.use((threads) => threads.projects).pipe(Effect.provide(catalog))
    }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.timeout('30 seconds')),
  )

  expect(projects).toEqual(['/saved-project'])
})

test('clamps acknowledgments to saved events and never lowers the read sequence', async () => {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-catalog-' })
      const filename = join(directory, 'threads.sqlite')
      const catalog = threadCatalogLayer(filename)
      const id = ThreadId.make('saved')
      using db = new Database(filename)

      db.run(`CREATE TABLE threads (
        id TEXT PRIMARY KEY NOT NULL,
        cwd TEXT NOT NULL,
        system_prompt TEXT NOT NULL,
        model TEXT NOT NULL,
        thinking TEXT NOT NULL,
        speed TEXT NOT NULL,
        tool_mode TEXT NOT NULL,
        project TEXT,
        origin_input TEXT
      ) WITHOUT ROWID`)

      db.run('CREATE TABLE projects (path TEXT PRIMARY KEY NOT NULL) WITHOUT ROWID')

      db.run('CREATE UNIQUE INDEX threads_origin_input ON threads (origin_input)')

      db.run(
        "INSERT INTO threads VALUES (?, '/project', '', 'test', 'low', 'standard', 'code', NULL, NULL)",
        [id],
      )

      const ack = (sequence: number) =>
        Effect.flatMap(ThreadCatalog, (threads) => threads.markRead(id, sequence)).pipe(
          Effect.provide(catalog),
        )

      const read = () => db.query('SELECT read_sequence FROM threads').values()

      yield* Effect.all([Layer.build(catalog), Layer.build(threadCatalogLayer(filename))], {
        concurrency: 'unbounded',
      })

      yield* ack(99)

      const beforeEvents = read()

      db.run(
        'CREATE TABLE thread_events (thread_id TEXT, sequence INTEGER, PRIMARY KEY (thread_id, sequence)) WITHOUT ROWID',
      )

      db.run('INSERT INTO thread_events VALUES (?, 1), (?, 2), (?, 99)', [id, id, 'unrelated'])

      yield* ack(99)

      db.run('INSERT INTO thread_events VALUES (?, 3)', [id])

      yield* Effect.all([ack(1), ack(2), ack(0)], { concurrency: 'unbounded' })

      const unknown = yield* ThreadCatalog.use((threads) =>
        threads.markRead(ThreadId.make('missing'), 9),
      ).pipe(Effect.provide(catalog))

      return { beforeEvents, final: read(), unknown }
    }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.timeout('30 seconds')),
  )

  expect(result).toEqual({ beforeEvents: [[0]], final: [[2]], unknown: false })
})

test('rolls back the catalog migration and releases the write lock on failure', async () => {
  const { result, projects, columns } = await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-catalog-' })
      const filename = join(directory, 'threads.sqlite')
      using db = new Database(filename)

      db.run(`CREATE TABLE threads (
        id TEXT PRIMARY KEY NOT NULL,
        cwd TEXT NOT NULL,
        system_prompt TEXT NOT NULL,
        model TEXT NOT NULL,
        thinking TEXT NOT NULL,
        speed TEXT NOT NULL,
        tool_mode TEXT NOT NULL,
        origin_input TEXT
      ) WITHOUT ROWID`)

      db.run(`INSERT INTO threads VALUES
        ('one', '/project', '', 'test', 'low', 'standard', 'code', 'duplicate'),
        ('two', '/project', '', 'test', 'low', 'standard', 'code', 'duplicate')`)

      const result = yield* Effect.result(Layer.build(threadCatalogLayer(filename)))

      db.run('PRAGMA busy_timeout = 0')

      db.run('BEGIN IMMEDIATE')

      db.run('ROLLBACK')

      const projects = db.query("SELECT name FROM sqlite_schema WHERE name = 'projects'").values()

      const columns = db
        .query("SELECT name FROM pragma_table_info('threads') WHERE name = 'project'")
        .values()

      return { result, projects, columns }
    }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.timeout('30 seconds')),
  )

  expect(result).toMatchObject({
    _tag: 'Failure',
    failure: { _tag: 'ThreadCatalogError', operation: 'open' },
  })

  expect(projects).toEqual([])
  expect(columns).toEqual([])
})
