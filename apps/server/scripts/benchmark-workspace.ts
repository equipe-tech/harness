import { Database } from 'bun:sqlite'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { Console, Effect, FileSystem } from 'effect'

import { localWorkspace, WorkspaceReader } from '../src/workspace.ts'

const longRuns = Bun.argv.includes('--long-runs')
const threadCount = longRuns ? 60 : 200
const eventsPerThread = longRuns ? 600 : 2000
const eventsPerRun = longRuns ? eventsPerThread : 10
const responseText = longRuns ? 'a'.repeat(1600) : 'I found one change worth checking.'

const seed = (filename: string) => {
  using database = new Database(filename)

  database.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE threads (
      id TEXT PRIMARY KEY, cwd TEXT, model TEXT, thinking TEXT, read_sequence INTEGER NOT NULL DEFAULT 0
    ) WITHOUT ROWID;
    CREATE TABLE thread_events (
      thread_id TEXT, sequence INTEGER, payload TEXT, recorded_at INTEGER, PRIMARY KEY (thread_id, sequence)
    ) WITHOUT ROWID;
  `)

  const insertThread = database.prepare(
    "INSERT INTO threads VALUES (?, '/project', 'gpt-6.2-sol', 'medium', 0)",
  )

  const insertEvent = database.prepare('INSERT INTO thread_events VALUES (?, ?, ?, ?)')

  database.transaction(() => {
    for (let thread = 0; thread < threadCount; thread += 1) {
      const id = `thread-${thread}`

      insertThread.run(id)

      for (let index = 0; index < eventsPerThread; index += 1) {
        const runId = `run-${Math.floor(index / eventsPerRun)}`
        const inputId = `input-${runId}`
        const offset = index % eventsPerRun

        const payload =
          offset === 0
            ? {
                _tag: 'InputQueued',
                attachments: [],
                mentions: [],
                inputId,
                text: 'Review this change.',
                delivery: 'Interrupt',
              }
            : offset === 1
              ? { _tag: 'InputAccepted', inputId, runId }
              : offset === eventsPerRun - 1
                ? { _tag: 'RunEnded', runId }
                : {
                    _tag: 'ItemCompleted',
                    runId,
                    responseId: `response-${runId}`,
                    item: { _tag: 'AssistantText', text: responseText },
                  }

        insertEvent.run(id, index + 1, JSON.stringify(payload), index + 1)
      }
    }
  })()

  const count = database.query('SELECT COUNT(*) FROM thread_events').values()

  if (count[0]?.[0] !== threadCount * eventsPerThread) {
    throw new Error('Incorrect fixture size')
  }
}

const measure = Effect.fnUntraced(function* (filename: string, indexed: boolean) {
  const reader = yield* WorkspaceReader.pipe(Effect.provide(localWorkspace(filename)))
  const samples: Array<number> = []
  const cpu: Array<number> = []

  for (let index = 0; index < 7; index += 1) {
    const usage = process.cpuUsage()
    const start = performance.now()
    const { threads } = yield* reader.readWorkspace()
    const sample = performance.now() - start

    if (threads.length !== threadCount || threads.some(({ status }) => status !== 'Done')) {
      return yield* Effect.die('Unexpected workspace snapshot')
    }

    if (index >= 2) {
      const { user, system } = process.cpuUsage(usage)

      samples.push(sample)

      cpu.push((user + system) / 1000)
    }
  }

  yield* Console.log(
    JSON.stringify({
      threads: threadCount,
      eventsPerThread,
      eventsPerRun,
      indexed,
      cpuMilliseconds: cpu,
      reads: samples.length,
      milliseconds: samples,
    }),
  )
})

const benchmark = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-workspace-bench-' })
  const filename = join(directory, 'threads.sqlite')

  seed(filename)

  yield* measure(filename, false)

  yield* Effect.asVoid(ThreadStore).pipe(Effect.provide(ThreadStore.sqlite(filename)))

  yield* measure(filename, true)
})

await Effect.runPromise(benchmark.pipe(Effect.scoped, Effect.provide(BunServices.layer)))
