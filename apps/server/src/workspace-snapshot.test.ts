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
import { makeWorkspaceProjectionCache } from './workspace-projection-cache.ts'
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

      const database = yield* serverDatabase(filename)

      if (!database) {
        return yield* Effect.die('Missing database')
      }

      yield* database.reader.reserve

      const reader = yield* WorkspaceReader
      const before = yield* reader.readWorkspace()

      using external = new Database(filename)

      const text = `  Restored initial prompt  \n${'x'.repeat(4_194_304)}`

      external.run(
        'INSERT INTO thread_events (thread_id, sequence, payload, recorded_at) VALUES (?, ?, ?, ?)',
        [
          threadId,
          1,
          JSON.stringify({
            _tag: 'InputQueued',
            inputId: 'in-1',
            text,
            delivery: 'Interrupt',
            attachments: [],
            mentions: [],
          }),
          100,
        ],
      )

      const snapshot = yield* database.workspaceSnapshot()
      const after = yield* reader.readWorkspace()
      const again = yield* database.workspaceSnapshot()
      const detail = yield* reader.GetThread({ id: threadId })

      return {
        retained: snapshot === again,
        snapshotTitle: snapshot?.rows[0]?.title,
        checkpoint: snapshot?.checkpoint?.sequence,
        fullText: detail.timeline.some((item) => item._tag === 'Message' && item.text === text),
        beforeTitle: before.threads[0]?.title,
        afterListTitle: after.threads[0]?.title,
        afterDetailTitle: detail.title,
      }
    }).pipe(
      Effect.scoped,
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
    retained: true,
    snapshotTitle: 'Restored initial prompt  ',
    checkpoint: 1,
    fullText: true,
    beforeTitle: 'Untitled thread',
    afterListTitle: 'Restored initial prompt  ',
    afterDetailTitle: 'Restored initial prompt  ',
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

test('readers share settled summaries but reject reused revision and checkpoint values after restart', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const filename = join(yield* fs.makeTempDirectoryScoped(), 'threads.sqlite')
    using external = new Database(filename)

    external.exec(`
      CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, model TEXT, thinking TEXT, title TEXT);
      INSERT INTO threads VALUES ('one', '/repo', 'stub', 'medium', 'Original');
    `)

    const { project, checkpoint } = makeWorkspaceProjectionCache(
      noMeterSources,
      () => Effect.succeed(new Map()),
      1024,
    )

    const read = Effect.gen(function* () {
      const database = yield* serverDatabase(filename)
      const snapshot = database && (yield* database.workspaceSnapshot())

      if (!snapshot) {
        return yield* Effect.die('Missing snapshot')
      }

      return snapshot
    })

    const { second, hot } = yield* Effect.gen(function* () {
      const database = yield* serverDatabase(filename)

      if (!database) {
        return yield* Effect.die('Missing database')
      }

      const first = yield* read
      const hot = yield* project(first)

      yield* database.reader.reserve

      const second = yield* read

      expect(second).not.toBe(first)
      expect(yield* project(second)).toBe(hot)
      expect(yield* project(first)).toBe(hot)

      external.exec(
        "UPDATE threads SET title = 'Changed'; UPDATE thread_projection_revisions SET workspace = 0",
      )

      const changed = yield* project(yield* read)

      expect(changed.threads[0]?.title).toBe('Changed')
      expect(checkpoint(changed)?.sequence).toBe(1)

      external.run('UPDATE threads SET title = ?', [`  ${'長'.repeat(200)}`])

      external.exec(`
        UPDATE thread_projection_revisions SET workspace = 0;
        DELETE FROM workspace_changes;
        UPDATE workspace_change_cursor SET sequence = 0;
      `)

      return { second, hot }
    }).pipe(
      Effect.scoped,
      Effect.provide(ThreadStore.sqlite(filename)),
      Effect.provide(threadDatabaseWorkers(filename)),
    )

    yield* Effect.gen(function* () {
      const restarted = yield* read

      expect(restarted.revision).toBe(second.revision)
      expect(restarted.checkpoint).toEqual(checkpoint(hot))
      expect(restarted.rows[0]?.title).toBe('長'.repeat(120))
      expect((yield* project(restarted)).threads[0]?.title).toBe('長'.repeat(120))

      external.run("UPDATE workspace_change_cursor SET epoch = 'broken'")

      const unjournaled = yield* read

      expect(unjournaled.checkpoint).toBeUndefined()
      expect(unjournaled.revision).toBeUndefined()

      external.run("UPDATE workspace_change_cursor SET epoch = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'")

      external.run('UPDATE thread_projection_revisions SET workspace = -1')

      expect((yield* read).revision).toBeUndefined()

      external.exec(
        'UPDATE thread_projection_revisions SET workspace = 0; DROP TRIGGER projection_threads_update',
      )

      const fallback = yield* read

      expect(fallback.revision).toBeUndefined()
      expect(yield* project(fallback)).not.toBe(yield* project(restarted))
    }).pipe(Effect.provide(threadDatabaseWorkers(filename)))
  }).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  ))
