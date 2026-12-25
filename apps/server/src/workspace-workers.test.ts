import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { ThreadId } from '@harness/contracts/ids'
import { makeThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Effect, FileSystem } from 'effect'

import { localWorkspace, WorkspaceReader } from './workspace.ts'

const coordinator = ThreadId.make('coordinator')
const workers = ['worker-b', 'worker-a', 'worker-c'].map((id) => ThreadId.make(id))

const delegated = (worker: ThreadId, index: number) =>
  JSON.stringify({
    _tag: 'TaskDelegated',
    runId: 'run',
    toolCallId: `call-${index}`,
    worker,
    task: `Task ${index}`,
    ...(index === 0 && {
      role: { name: 'reviewer', readOnly: true, instructions: 'Review the change.' },
      settings: { model: 'gpt-6.2-sol', thinking: 'high', speed: 'fast' },
    }),
  })

test('marks worker threads with their coordinator and lists workers in delegation order', async () => {
  const result = await Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-workspace-workers-' })
    const filename = join(directory, 'threads.sqlite')
    using db = new Database(filename)

    db.exec(`
      CREATE TABLE projects (path TEXT PRIMARY KEY, name TEXT, removed_at INTEGER) WITHOUT ROWID;
      CREATE TABLE threads (
        id TEXT PRIMARY KEY, cwd TEXT, model TEXT, thinking TEXT, speed TEXT, system_prompt TEXT,
        project TEXT, read_sequence INTEGER NOT NULL DEFAULT 0, coordinator TEXT, account TEXT, archived_at INTEGER, title TEXT, pinned_at INTEGER
      ) WITHOUT ROWID;
      CREATE TABLE thread_events (
        thread_id TEXT, sequence INTEGER, payload TEXT, recorded_at INTEGER, PRIMARY KEY (thread_id, sequence)
      ) WITHOUT ROWID;
    `)

    for (const id of [coordinator, ...workers]) {
      db.run(
        "INSERT INTO threads (id, cwd, model, thinking, speed, system_prompt, coordinator) VALUES (?, '/project', 'gpt-6.2-sol', 'medium', 'standard', '', ?)",
        [id, id === coordinator ? null : coordinator],
      )
    }

    for (const [index, worker] of workers.entries()) {
      db.run('INSERT INTO thread_events VALUES (?, ?, ?, ?)', [
        coordinator,
        index + 1,
        delegated(worker, index),
        100 + index,
      ])
    }

    const reader = yield* WorkspaceReader.pipe(
      Effect.provide(localWorkspace(filename, yield* makeThreadAuthority)),
    )

    const { threads } = yield* reader.readWorkspace()
    const detail = yield* reader.GetThread({ id: coordinator })

    return {
      coordinators: threads.map(({ id, coordinator: owner }) => `${id} < ${owner ?? 'none'}`),
      workers: detail.workers?.map(String),
      profiles: detail.workerProfiles,
    }
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise)

  expect(result).toEqual({
    coordinators: [
      'coordinator < none',
      'worker-a < coordinator',
      'worker-b < coordinator',
      'worker-c < coordinator',
    ],
    workers: ['worker-b', 'worker-a', 'worker-c'],
    profiles: [
      {
        id: ThreadId.make('worker-b'),
        name: 'reviewer',
        settings: { model: 'gpt-6.2-sol', thinking: 'high', speed: 'fast' },
      },
      { id: ThreadId.make('worker-a'), name: 'worker' },
      { id: ThreadId.make('worker-c'), name: 'worker' },
    ],
  })
})
