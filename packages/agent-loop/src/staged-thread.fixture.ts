import { Database } from 'bun:sqlite'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { Effect, FileSystem } from 'effect'
import type { Scope } from 'effect'

import type { StartDatabaseWorker } from './database-pool.ts'
import { serverDatabase, threadDatabaseWorkers } from './thread-database.ts'
import { ThreadStore } from './thread-store.ts'

type Storage = NonNullable<Effect.Success<ReturnType<typeof serverDatabase>>>

export const stagedThreadScenario = <A, E>(
  use: (
    store: ThreadStore['Service'],
    db: Database,
    storage: Storage,
  ) => Effect.Effect<A, E, Scope.Scope>,
  worker?: StartDatabaseWorker,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const filename = join(yield* fs.makeTempDirectoryScoped(), 'staging.sqlite')
    using db = new Database(filename)

    return yield* Effect.gen(function* () {
      const storage = yield* serverDatabase(filename)

      if (!storage) {
        return yield* Effect.die('No server database.')
      }

      return yield* use(yield* ThreadStore, db, storage)
    }).pipe(
      Effect.scoped,
      Effect.provide(ThreadStore.sqlite(filename)),
      Effect.provide(threadDatabaseWorkers(filename, worker)),
    )
  }).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
