import { Database } from 'bun:sqlite'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { Effect, FileSystem } from 'effect'
import type { Scope } from 'effect'
import type { SqlError } from 'effect/sql/SqlError'

import { serverDatabase, threadDatabaseWorkers } from './thread-database.ts'
import { ThreadStore } from './thread-store.ts'

export type ReadChanges = NonNullable<
  Effect.Success<ReturnType<typeof serverDatabase>>
>['workspaceChanges']

export const seedCatalog = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const filename = join(yield* fs.makeTempDirectoryScoped(), 'threads.sqlite')
  using seed = new Database(filename)

  seed.exec(`
    CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT) WITHOUT ROWID;
    CREATE TABLE thread_starts (id TEXT PRIMARY KEY, request TEXT) WITHOUT ROWID;
    CREATE TABLE projects (path TEXT PRIMARY KEY, name TEXT) WITHOUT ROWID;
    CREATE TABLE unrelated (value TEXT);
  `)

  return filename
})

export const requiredDatabase = Effect.fnUntraced(function* (filename: string) {
  const database = yield* serverDatabase(filename)

  return database ?? (yield* Effect.die('Missing server database'))
})

export const withServerStore = <A, E>(filename: string, effect: Effect.Effect<A, E, ThreadStore>) =>
  effect.pipe(
    Effect.provide(ThreadStore.sqlite(filename)),
    Effect.provide(threadDatabaseWorkers(filename)),
  )

export const open = <A, E>(
  filename: string,
  use: (read: ReadChanges, external: Database) => Effect.Effect<A, E>,
) =>
  withServerStore(
    filename,
    Effect.gen(function* () {
      const database = yield* requiredDatabase(filename)
      using external = new Database(filename)

      return yield* use(database.workspaceChanges, external)
    }),
  )

export const withCatalog = <E>(use: (filename: string) => Effect.Effect<void, E, Scope.Scope>) =>
  Effect.flatMap(seedCatalog, use).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

export const withJournal = (
  use: (read: ReadChanges, db: Database) => Effect.Effect<void, SqlError>,
) => withCatalog((filename) => open(filename, use))
