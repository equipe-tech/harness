import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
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
