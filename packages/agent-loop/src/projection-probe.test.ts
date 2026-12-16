import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { Effect, FileSystem, Queue } from 'effect'

import type { ProjectionNotice } from './database-protocol.ts'
import { makeWorkerQueryCache, readWorkspaceCheckpoint } from './database-worker-queries.ts'
import { makeProjectionProbe } from './projection-probe.ts'
import { makeProjectionVersion } from './projection-revisions.ts'
import { serverDatabase, threadDatabaseWorkers } from './thread-database.ts'
import { ThreadStore } from './thread-store.ts'

test('a reader notifies only changed projections across external commits and never samples a pinned transaction', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const filename = join(yield* fs.makeTempDirectoryScoped(), 'monitor.sqlite')
    using external = new Database(filename)

    external.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, model TEXT, thinking TEXT, read_sequence INTEGER);
      CREATE TABLE unrelated (value INTEGER);
      INSERT INTO threads VALUES ('one', '/repo', 'model', 'medium', 0);
    `)

    yield* Effect.gen(function* () {
      yield* ThreadStore

      using reader = new Database(filename, { readonly: true })
      const notices: Array<ProjectionNotice> = []

      const cache = makeWorkerQueryCache()
      const version = makeProjectionVersion(reader, (db) => readWorkspaceCheckpoint(db, cache))
      const sample = makeProjectionProbe(reader, version, (notice) => notices.push(notice))

      sample()

      external.exec(
        'INSERT INTO unrelated VALUES (1); BEGIN; UPDATE threads SET read_sequence = 1; ROLLBACK;',
      )

      sample()

      sample()

      expect(notices.splice(0)).toEqual([
        { _tag: 'ProjectionChanged', workspace: true, tasks: true },
      ])

      external.exec('UPDATE threads SET read_sequence = 2')

      sample()

      sample()

      expect(notices.splice(0)).toEqual([
        { _tag: 'ProjectionChanged', workspace: true, tasks: false },
      ])

      external.run("INSERT INTO thread_events VALUES ('one',1,?,10)", [
        JSON.stringify({
          _tag: 'TaskDelegated',
          runId: 'r',
          worker: 'w',
          toolCallId: 't',
          task: 'work',
        }),
      ])

      sample()

      expect(notices.at(-1)?.tasks).toBe(true)

      notices.length = 0

      reader.exec('BEGIN; SELECT * FROM threads;')

      external.exec('UPDATE threads SET read_sequence = 3')

      sample()

      expect(reader.inTransaction).toBe(true)
      expect(reader.query('SELECT read_sequence FROM threads').values()).toEqual([[2]])

      reader.exec('COMMIT')

      sample()

      sample()

      expect(notices).toEqual([
        { _tag: 'ProjectionChanged', workspace: true, tasks: true },
        { _tag: 'ProjectionChanged', workspace: true, tasks: true },
      ])
    }).pipe(
      Effect.provide(ThreadStore.sqlite(filename)),
      Effect.provide(threadDatabaseWorkers(filename)),
    )
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise))

test('workspace and task listeners share a reader and resume monitoring on its replacement', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const filename = join(yield* fs.makeTempDirectoryScoped(), 'monitor.sqlite')
    const enabled = yield* Queue.unbounded<Worker>()
    const commands: Array<boolean> = []
    const notices: Array<string> = []

    class Reader extends Worker {
      override postMessage(message: { readonly _tag: string; readonly enabled: boolean }) {
        super.postMessage(message)

        if (message._tag === 'Monitor') {
          commands.push(message.enabled)

          if (message.enabled) {
            Queue.offerUnsafe(enabled, this)
          }
        }
      }
    }

    yield* Effect.gen(function* () {
      const storage = yield* serverDatabase(filename)

      if (!storage) {
        return yield* Effect.die('Missing storage')
      }

      yield* storage.reader`SELECT 1`

      yield* Effect.gen(function* () {
        yield* storage.monitor('workspace', () => notices.push('workspace'))

        yield* storage.monitor('tasks', () => notices.push('tasks'))

        const original = yield* Queue.take(enabled)

        expect(commands).toEqual([true])

        original.terminate()

        const next = yield* Queue.take(enabled)

        expect(next === original).toBe(false)
        expect(notices).toEqual(['workspace', 'tasks'])
      }).pipe(Effect.scoped)

      expect(commands).toEqual([true, true, false])
    }).pipe(
      Effect.provide(ThreadStore.sqlite(filename)),
      Effect.provide(threadDatabaseWorkers(filename, (url) => new Reader(url))),
    )
  }).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('15 seconds'),
    Effect.runPromise,
  ))
