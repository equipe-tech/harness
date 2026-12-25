import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { threadDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { ThreadId } from '@harness/contracts/ids'
import { ThreadFrame } from '@harness/contracts/workspace-rpc'
import { makeThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Effect, FileSystem, Schema, Stream } from 'effect'

import { workspaceCatalogTables } from '../../../packages/agent-loop/src/workspace-catalog.fixture.ts'
import { observeActivity, run } from './scenario.test-utils.ts'
import { makeThreadChanges } from './thread-changes.ts'
import { watchThread } from './thread-watch.ts'
import { makeTimelineBases } from './timeline-bases.ts'
import { localWorkspace, WorkspaceReader } from './workspace.ts'

const id = ThreadId.make('one')
const snoozed = { state: 'Snoozed', revision: 'later', at: 41, wakeOnResult: false } as const
const active = { state: 'Active', revision: 'awake', at: 42, never: true } as const

const catalog = Effect.fnUntraced(function* (tables: string) {
  const fs = yield* FileSystem.FileSystem
  const file = join(yield* fs.makeTempDirectoryScoped(), 'threads.sqlite')
  using db = new Database(file)

  db.exec(`
    PRAGMA journal_mode = WAL;
    ${tables}
    INSERT INTO threads (id, cwd, model, thinking, speed, system_prompt) VALUES ('one', '/project', 'stub', 'medium', 'standard', '');
  `)

  return file
})

const addHistory = (db: Database) => {
  db.exec(`
    CREATE TABLE thread_events (thread_id TEXT, sequence INTEGER, payload TEXT, recorded_at INTEGER, PRIMARY KEY (thread_id, sequence));
    INSERT INTO thread_events (thread_id, sequence, payload) VALUES ('one', 1, '{"_tag":"InputAccepted","inputId":"input","runId":"run"}');
    INSERT INTO thread_events (thread_id, sequence, payload) VALUES ('one', 7, '{"_tag":"ItemCompleted","runId":"run","responseId":"reply","item":{"_tag":"AssistantText","text":"ok"}}');
  `)

  db.run('UPDATE threads SET lifecycle = ?', [JSON.stringify(snoozed)])
}

test('read-only fallback projects the event maximum and patches lifecycle without new history', () =>
  run(
    Effect.gen(function* () {
      const file = yield* catalog(`
        CREATE TABLE projects (path TEXT PRIMARY KEY, name TEXT, removed_at INTEGER) WITHOUT ROWID;
        CREATE TABLE threads (
          id TEXT PRIMARY KEY, cwd TEXT, model TEXT, thinking TEXT, speed TEXT, system_prompt TEXT,
          project TEXT, read_sequence INTEGER NOT NULL DEFAULT 0, coordinator TEXT, account TEXT, archived_at INTEGER, title TEXT, pinned_at INTEGER
        );
      `)

      using db = new Database(file)

      const reader = yield* WorkspaceReader.pipe(
        Effect.provide(localWorkspace(file, yield* makeThreadAuthority)),
      )

      const legacy = yield* reader.readWorkspace()

      expect(legacy.threads[0]?.lifecycleSequence).toBe(0)
      expect(legacy.threads[0]).not.toHaveProperty('lifecycle')
      expect((yield* reader.GetThread({ id })).lifecycleSequence).toBe(0)

      db.exec('ALTER TABLE threads ADD COLUMN lifecycle TEXT')

      addHistory(db)

      const changes = makeThreadChanges()

      const pull = yield* Stream.toPull(
        watchThread(reader, { changes, tail: () => undefined }, id, {
          metadata: true,
          patches: makeTimelineBases(),
        }),
      )

      expect((yield* reader.readWorkspace()).threads).toMatchObject([
        { lifecycle: snoozed, lifecycleSequence: 7 },
      ])

      expect(yield* pull).toMatchObject([
        { _tag: 'Detail', thread: { lifecycle: snoozed, lifecycleSequence: 7, sequence: 7 } },
      ])

      db.run('UPDATE threads SET lifecycle = ?', [JSON.stringify(active)])

      changes.publish(id, 'Interactive')

      expect((yield* reader.revision(id)).lifecycle).toEqual(active)

      expect(Schema.encodeSync(ThreadFrame)((yield* pull)[0])).toMatchObject({
        _tag: 'Patch',
        from: 7,
        thread: { lifecycle: active, lifecycleSequence: 7, sequence: 7 },
        timeline: [],
      })

      db.run('UPDATE threads SET lifecycle = NULL')

      changes.publish(id, 'Interactive')

      const cleared = Schema.encodeSync(ThreadFrame)((yield* pull)[0])

      expect(cleared).toMatchObject({ _tag: 'Patch', thread: { lifecycleSequence: 7 } })
      expect(cleared).not.toHaveProperty('thread.lifecycle')
    }),
  ))

test('a worker active-row recheck pairs a new run result with the refreshed lifecycle', () =>
  run(
    Effect.gen(function* () {
      const file = yield* catalog(workspaceCatalogTables)
      using db = new Database(file)

      addHistory(db)

      const authority = yield* makeThreadAuthority

      const probe = Effect.sync(() => {
        db.run('UPDATE threads SET lifecycle = ?', [JSON.stringify(active)])

        db.run(`INSERT INTO thread_events (thread_id, sequence, payload) VALUES
          ('one', 9, '{"_tag":"RunEnded","runId":"run"}')`)

        return false
      })

      const result = yield* WorkspaceReader.use((reader) => reader.readWorkspace()).pipe(
        Effect.provide(
          localWorkspace(
            file,
            observeActivity(authority, () => probe),
          ),
        ),
        Effect.provide(ThreadStore.sqlite(file)),
        Effect.provide(threadDatabaseWorkers(file)),
      )

      expect(result.threads).toMatchObject([
        { id, lifecycle: active, lifecycleSequence: 9, status: 'Done' },
      ])

      const direct = yield* WorkspaceReader.use((reader) => reader.readWorkspace()).pipe(
        Effect.provide(localWorkspace(file, authority)),
      )

      expect(direct.threads).toEqual(result.threads)
    }),
  ))
