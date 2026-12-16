import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { serverDatabase, threadDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { ThreadId } from '@harness/contracts/ids'
import { ThreadCatalog, threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Effect, FileSystem } from 'effect'

import { noMeterSources } from './workspace-meters.ts'
import { localWorkspace, WorkspaceReader } from './workspace.ts'

test('worker-backed workspace list refreshes the derived title when queued input arrives out of order', async () => {
  const observed = await Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-ws-snapshot-' })
    const filename = join(directory, 'threads.sqlite')
    const threadId = ThreadId.make('late-queued')

    {
      using seed = new Database(filename)

      seed.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE threads (
          id TEXT PRIMARY KEY, cwd TEXT, model TEXT, thinking TEXT, speed TEXT, system_prompt TEXT, tool_mode TEXT
        ) WITHOUT ROWID;
        CREATE TABLE thread_events (
          thread_id TEXT, sequence INTEGER, payload TEXT, recorded_at INTEGER, PRIMARY KEY (thread_id, sequence)
        ) WITHOUT ROWID;
      `)

      seed.run(
        "INSERT INTO threads VALUES (?, '/project', 'gpt-6.2-sol', 'medium', 'standard', '', 'direct')",
        [threadId],
      )

      seed.run('INSERT INTO thread_events VALUES (?, ?, ?, ?)', [
        threadId,
        2,
        JSON.stringify({ _tag: 'InputAccepted', inputId: 'in-1', runId: 'run-1' }),
        110,
      ])

      seed.run('INSERT INTO thread_events VALUES (?, ?, ?, ?)', [
        threadId,
        3,
        JSON.stringify({ _tag: 'RunEnded', runId: 'run-1' }),
        120,
      ])
    }

    return yield* Effect.gen(function* () {
      yield* ThreadStore

      const reader = yield* WorkspaceReader
      const before = yield* reader.readWorkspace()

      using external = new Database(filename)

      external.run('INSERT INTO thread_events VALUES (?, ?, ?, ?)', [
        threadId,
        1,
        JSON.stringify({
          _tag: 'InputQueued',
          inputId: 'in-1',
          text: 'Restored initial prompt',
          delivery: 'Interrupt',
          attachments: [],
          mentions: [],
        }),
        100,
      ])

      const after = yield* reader.readWorkspace()
      const detail = yield* reader.GetThread({ id: threadId })

      return {
        beforeTitle: before.threads[0]?.title,
        afterListTitle: after.threads[0]?.title,
        afterDetailTitle: detail.title,
      }
    }).pipe(
      Effect.provide(ThreadStore.sqlite(filename)),
      Effect.provide(localWorkspace(filename)),
      Effect.provide(threadDatabaseWorkers(filename)),
    )
  }).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

  expect(observed).toEqual({
    beforeTitle: 'Untitled thread',
    afterListTitle: 'Restored initial prompt',
    afterDetailTitle: 'Restored initial prompt',
  })
})

test('settled thread with a SQLite BLOB title returns a typed WorkspaceError instead of defecting', async () => {
  const reason = await Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-ws-blob-' })
    const filename = join(directory, 'threads.sqlite')

    {
      using seed = new Database(filename)

      seed.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE threads (
          id TEXT PRIMARY KEY, cwd TEXT, model TEXT, thinking TEXT, speed TEXT, system_prompt TEXT, tool_mode TEXT, title TEXT
        ) WITHOUT ROWID;
        CREATE TABLE thread_events (
          thread_id TEXT, sequence INTEGER, payload TEXT, recorded_at INTEGER, PRIMARY KEY (thread_id, sequence)
        ) WITHOUT ROWID;
      `)

      seed.run(
        "INSERT INTO threads VALUES ('blob-thread', '/project', 'gpt-6.2-sol', 'medium', 'standard', '', 'direct', ?)",
        [new Uint8Array([1, 2, 3])],
      )

      seed.run('INSERT INTO thread_events VALUES (?, ?, ?, ?)', [
        'blob-thread',
        1,
        JSON.stringify({ _tag: 'RunEnded', runId: 'run-1' }),
        100,
      ])
    }

    return yield* Effect.gen(function* () {
      yield* ThreadStore

      const reader = yield* WorkspaceReader
      const error = yield* Effect.flip(reader.readWorkspace())

      return error.reason
    }).pipe(
      Effect.provide(ThreadStore.sqlite(filename)),
      Effect.provide(localWorkspace(filename)),
      Effect.provide(threadDatabaseWorkers(filename)),
    )
  }).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

  expect(reason).toBe('Unavailable')
})

test('renaming a project during active resolution keeps one consistent snapshot project name', async () => {
  const observed = await Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-ws-rename-' })
    const filename = join(directory, 'threads.sqlite')

    {
      using seed = new Database(filename)

      seed.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE projects (path TEXT PRIMARY KEY, name TEXT) WITHOUT ROWID;
        CREATE TABLE threads (
          id TEXT PRIMARY KEY, cwd TEXT, project TEXT, model TEXT, thinking TEXT, speed TEXT, system_prompt TEXT, tool_mode TEXT
        ) WITHOUT ROWID;
        CREATE TABLE thread_events (
          thread_id TEXT, sequence INTEGER, payload TEXT, recorded_at INTEGER, PRIMARY KEY (thread_id, sequence)
        ) WITHOUT ROWID;
      `)

      seed.run("INSERT INTO projects VALUES ('/project', 'Alpha')")

      seed.run(
        "INSERT INTO threads VALUES ('settled-1', '/project', '/project', 'gpt-6.2-sol', 'medium', 'standard', '', 'direct')",
      )

      seed.run(
        "INSERT INTO threads VALUES ('active-1', '/project', '/project', 'gpt-6.2-sol', 'medium', 'standard', '', 'direct')",
      )

      seed.run('INSERT INTO thread_events VALUES (?, ?, ?, ?)', [
        'settled-1',
        1,
        JSON.stringify({ _tag: 'RunEnded', runId: 'run-1' }),
        100,
      ])

      seed.run('INSERT INTO thread_events VALUES (?, ?, ?, ?)', [
        'active-1',
        1,
        JSON.stringify({ _tag: 'InputAccepted', inputId: 'in-1', runId: 'run-2' }),
        110,
      ])
    }

    let renamed = false

    const probeActivity = (_db: string, _id: ThreadId) =>
      Effect.sync(() => {
        if (!renamed) {
          renamed = true

          using external = new Database(filename)

          external.run("UPDATE projects SET name = 'Beta' WHERE path = '/project'")
        }

        return true
      })

    return yield* Effect.gen(function* () {
      yield* ThreadStore

      const reader = yield* WorkspaceReader
      const first = yield* reader.readWorkspace()
      const second = yield* reader.readWorkspace()

      return {
        firstNames: first.threads.map((thread) => [thread.id, thread.projectName, thread.status]),
        secondNames: second.threads.map((thread) => [thread.id, thread.projectName, thread.status]),
      }
    }).pipe(
      Effect.provide(ThreadStore.sqlite(filename)),
      Effect.provide(
        localWorkspace(filename, threadCatalogLayer(filename), noMeterSources, probeActivity),
      ),
      Effect.provide(threadDatabaseWorkers(filename)),
    )
  }).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

  expect(observed).toEqual({
    firstNames: [
      ['active-1', 'Alpha', 'Running'],
      ['settled-1', 'Alpha', 'Done'],
    ],
    secondNames: [
      ['active-1', 'Beta', 'Running'],
      ['settled-1', 'Beta', 'Done'],
    ],
  })
})

test('adding the catalog on live event workers requires a new journal epoch before project replay', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const filename = join(yield* fs.makeTempDirectoryScoped(), 'threads.sqlite')

    yield* Effect.gen(function* () {
      const database = yield* serverDatabase(filename)
      const reopen = Effect.void.pipe(Effect.provide(ThreadStore.sqlite(filename)))

      yield* reopen

      const before = database && (yield* database.workspaceChanges())

      if (!before || !database) {
        return yield* Effect.die('Missing initial journal')
      }

      yield* ThreadCatalog.use((catalog) =>
        Effect.gen(function* () {
          yield* catalog.addProject('/early')

          expect(yield* database.workspaceChanges(before.cursor)).toBeNull()

          yield* reopen

          const repaired = yield* database.workspaceChanges(before.cursor)

          if (!repaired) {
            return yield* Effect.die('Missing repaired journal')
          }

          expect(repaired.cursor.epoch).not.toBe(before.cursor.epoch)
          expect(repaired.changes).toBeNull()

          yield* catalog.addProject('/next')

          expect((yield* database.workspaceChanges(repaired.cursor))?.changes).toEqual([
            { kind: 'Project', id: '/next' },
          ])
        }),
      ).pipe(Effect.provide(threadCatalogLayer(filename)))
    }).pipe(Effect.provide(threadDatabaseWorkers(filename)))
  }).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  ))
