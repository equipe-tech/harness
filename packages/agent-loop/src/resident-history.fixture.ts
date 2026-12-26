import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { Effect, FileSystem } from 'effect'
import type { Scope } from 'effect'
import { TestClock } from 'effect/testing'

import { delayedReply } from './database-reply.fixture.ts'
import { serverDatabase, residentDatabaseWorkers } from './thread-database.ts'
import { ThreadStore } from './thread-store.ts'

type Server = NonNullable<Effect.Success<ReturnType<typeof serverDatabase>>>

export const scenario = <E>(
  use: (
    store: ThreadStore['Service'],
    database: Server,
    delay: Effect.Success<typeof delayedReply>,
  ) => Effect.Effect<void, E, Scope.Scope>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const filename = join(yield* fs.makeTempDirectoryScoped(), 'threads.sqlite')
    const delay = yield* delayedReply

    yield* Effect.gen(function* () {
      const database = yield* serverDatabase(filename)

      if (!database) {
        return yield* Effect.die('Missing database')
      }

      yield* use(yield* ThreadStore, database, delay)
    }).pipe(
      Effect.provide(ThreadStore.sqlite(filename)),
      Effect.provide(residentDatabaseWorkers(filename, delay.start)),
    )
  }).pipe(
    Effect.scoped,
    Effect.provide([BunFileSystem.layer, TestClock.layer()]),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
