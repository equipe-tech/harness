import { Database } from 'bun:sqlite'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { serverDatabase, threadDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { Console, Effect, FileSystem, Queue, Stream } from 'effect'

import { makeThreadChanges } from '../src/thread-changes.ts'
import { makeWorkspaceWatch } from '../src/workspace-watch.ts'
import { localWorkspace, WorkspaceReader } from '../src/workspace.ts'

const benchmark = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const filename = join(yield* fs.makeTempDirectoryScoped(), 'monitor.sqlite')
  using external = new Database(filename)

  external.exec(`
    CREATE TABLE projects (path TEXT PRIMARY KEY, name TEXT, removed_at INTEGER) WITHOUT ROWID;
    CREATE TABLE threads (
      id TEXT PRIMARY KEY, cwd TEXT, model TEXT, thinking TEXT, read_sequence INTEGER, title TEXT,
      project TEXT, coordinator TEXT, archived_at INTEGER, pinned_at INTEGER
    );
    INSERT INTO threads (id, cwd, model, thinking, read_sequence, title) VALUES ('one', '/repo', 'model', 'medium', 0, 'Initial');
    CREATE TABLE unrelated (value INTEGER);
  `)

  const monitor: Array<boolean> = []
  let reads = 0

  class Probe extends Worker {
    override postMessage(message: { readonly _tag: string; readonly enabled: boolean }) {
      if (message._tag === 'Monitor') {
        monitor.push(message.enabled)
      } else if (message._tag === 'WorkspaceSnapshot') {
        reads++
      }

      super.postMessage(message)
    }
  }

  const result = yield* Effect.gen(function* () {
    const reader = yield* WorkspaceReader
    const storage = yield* serverDatabase(filename)
    const tasks = yield* Queue.unbounded<void>()

    if (!storage) {
      return yield* Effect.die('Missing reader pool')
    }

    yield* storage.monitor('tasks', () => Queue.offerUnsafe(tasks, undefined))

    const snapshots = yield* Queue.unbounded<void>()

    const watch = yield* makeWorkspaceWatch(
      {
        ...reader,
        readWorkspace: () =>
          reader.readWorkspace().pipe(Effect.tap(() => Queue.offer(snapshots, undefined))),
      },
      makeThreadChanges(),
    )

    const first = yield* Stream.toPull(watch)
    const second = yield* Stream.toPull(watch)

    const check = (title: string) =>
      Effect.forEach(
        [first, second],
        (pull) =>
          Effect.gen(function* () {
            if ((yield* pull)[0].threads[0]?.title !== title) {
              return yield* Effect.die('Incorrect workspace title')
            }
          }),
        { discard: true },
      )

    yield* check('Initial')

    yield* Queue.take(tasks)

    yield* Queue.take(snapshots)

    yield* Queue.take(snapshots)

    external.run('INSERT INTO unrelated VALUES (1)')

    const start = performance.now()

    external.run("UPDATE threads SET title = 'External'")

    yield* check('External')

    const workspaceMs = performance.now() - start

    if ((yield* Queue.size(tasks)) !== 0) {
      return yield* Effect.die('Unrelated commit woke task maintenance')
    }

    const taskStart = performance.now()

    external.run(
      "INSERT INTO thread_events (thread_id, sequence, payload, recorded_at) VALUES ('one',1,?,10)",
      [
        JSON.stringify({
          _tag: 'TaskDelegated',
          runId: 'r',
          worker: 'w',
          toolCallId: 't',
          task: 'work',
        }),
      ],
    )

    yield* Queue.take(tasks)

    const open = yield* storage.taskProgress(null)

    if (open?.length !== 1 || open[0]?.threadId !== 'one') {
      return yield* Effect.die('Missing open task')
    }

    return { workspaceMs, taskMs: performance.now() - taskStart }
  }).pipe(
    Effect.scoped,
    Effect.provide(localWorkspace(filename)),
    Effect.provide(ThreadStore.sqlite(filename)),
    Effect.provide(threadDatabaseWorkers(filename, (url) => new Probe(url))),
  )

  if (monitor.length !== 2 || !monitor[0] || monitor[1]) {
    return yield* Effect.die('Expected one monitor enable command followed by one disable command')
  }

  yield* Console.log(JSON.stringify({ ...result, reads, monitor }))
})

await benchmark.pipe(
  Effect.scoped,
  Effect.provide(BunServices.layer),
  Effect.timeout('45 seconds'),
  Effect.runPromise,
)
