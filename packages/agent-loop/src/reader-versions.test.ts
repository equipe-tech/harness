import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { Effect, FileSystem } from 'effect'

import { serverDatabase, threadDatabaseWorkers } from './thread-database.ts'

test('each reader detects commits independently and a lost reply or replacement forces a refresh', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const filename = join(yield* fs.makeTempDirectoryScoped(), 'threads.sqlite')
    let terminate = false

    const workers = threadDatabaseWorkers(filename, (url, readonly) => {
      const worker = new Worker(url)

      if (readonly) {
        worker.addEventListener('message', (event) => {
          if (terminate) {
            terminate = false

            event.stopImmediatePropagation()

            worker.terminate()
          }
        })
      }

      return worker
    })

    yield* Effect.gen(function* () {
      const database = yield* serverDatabase(filename)

      if (!database) {
        return yield* Effect.die('Missing database')
      }

      const { sql } = database.writer

      yield* sql`CREATE TABLE note (value TEXT)`

      const changed = yield* database.trackVersions
      const both = Effect.all([changed, changed], { concurrency: 2 })

      expect(yield* both).toEqual([false, false])

      terminate = true

      expect(yield* changed).toBe(true)
      expect((yield* both).sort()).toEqual([false, true])
      expect(yield* both).toEqual([false, false])

      const separate = yield* database.trackVersions

      yield* sql`INSERT INTO note VALUES ('work')`

      expect(yield* both).toEqual([true, true])
      expect(yield* separate).toBe(true)
      expect(yield* both).toEqual([false, false])
    }).pipe(Effect.provide(workers))
  }).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('10 seconds'),
    Effect.runPromise,
  ))
