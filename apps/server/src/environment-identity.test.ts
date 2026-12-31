import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { residentDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { Effect, FileSystem, Layer, Schema } from 'effect'

import { loadEnvironmentId } from './environment-identity.ts'
import { run } from './scenario.test-utils.ts'

const databasePath = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem

  return join(yield* fs.makeTempDirectoryScoped(), 'threads.sqlite')
})

test('concurrent first opens agree on the identity returned after a restart', () =>
  run(
    Effect.gen(function* () {
      const database = yield* databasePath

      const [first, second] = yield* Effect.gen(function* () {
        const left = yield* Layer.build(residentDatabaseWorkers(database))
        const right = yield* Layer.build(residentDatabaseWorkers(database))
        const load = loadEnvironmentId(database)

        return yield* Effect.all(
          [load.pipe(Effect.provideContext(left)), load.pipe(Effect.provideContext(right))],
          { concurrency: 'unbounded' },
        )
      }).pipe(Effect.scoped)

      const restarted = yield* loadEnvironmentId(database).pipe(
        Effect.provide(residentDatabaseWorkers(database)),
      )

      expect(Schema.is(Schema.String.check(Schema.isUUID(4)))(first)).toBe(true)
      expect(second).toBe(first)
      expect(restarted).toBe(first)
    }),
  ))

test('the identity follows a moved database and not a replacement at its old path', () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const database = yield* databasePath
      const moved = yield* databasePath
      const original = yield* loadEnvironmentId(database)

      yield* fs.rename(database, moved)

      const replacement = yield* loadEnvironmentId(database)

      expect(replacement).not.toBe(original)
      expect(yield* loadEnvironmentId(moved)).toBe(original)
      expect(yield* loadEnvironmentId(database)).toBe(replacement)
    }),
  ))

test('an invalid saved identity fails to load without being replaced', () =>
  run(
    Effect.gen(function* () {
      const database = yield* databasePath

      yield* loadEnvironmentId(database)

      using db = new Database(database)

      db.run("UPDATE environment_identity SET id = 'invalid'")

      const error = yield* Effect.flip(loadEnvironmentId(database))

      expect(error._tag).toBe('SchemaError')
      expect(db.query('SELECT id FROM environment_identity').values()).toEqual([['invalid']])
    }),
  ))

test('an ambiguous database cannot present either of its identities', () =>
  run(
    Effect.gen(function* () {
      const database = yield* databasePath
      using db = new Database(database, { create: true })

      db.run('CREATE TABLE environment_identity (singleton INTEGER, id TEXT)')

      db.run(`INSERT INTO environment_identity VALUES
        (1, 'f5ac03b3-1e55-47c7-82f9-7923cef740b0'),
        (1, '74666b71-73bd-4a83-a332-27b49a87b9d2')`)

      const error = yield* Effect.flip(loadEnvironmentId(database))

      expect(error._tag).toBe('SchemaError')
    }),
  ))
