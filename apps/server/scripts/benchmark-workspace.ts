import { Database } from 'bun:sqlite'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { threadDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { readOpenTaskRuns, ThreadStore } from '@harness/agent-loop/thread-store'
import { RunId, ThreadId } from '@harness/contracts/ids'
import { Console, Effect, Fiber, FileSystem } from 'effect'
import { isSqlError } from 'effect/sql/SqlError'

import { localWorkspace, WorkspaceReader } from '../src/workspace.ts'

const longRuns = Bun.argv.includes('--long-runs')
const reconnect = Bun.argv.includes('--reconnect')

if (longRuns && reconnect) {
  throw new Error('Choose one workspace fixture')
}

const { threadCount, eventsPerThread, eventsPerRun, responseText } = reconnect
  ? { threadCount: 500, eventsPerThread: 200, eventsPerRun: 20, responseText: 'a'.repeat(1900) }
  : longRuns
    ? { threadCount: 60, eventsPerThread: 600, eventsPerRun: 600, responseText: 'a'.repeat(1600) }
    : {
        threadCount: 200,
        eventsPerThread: 2000,
        eventsPerRun: 10,
        responseText: 'I found one change worth checking.',
      }

const runItem = (thread: number, offset: number, runId: string) => {
  if (reconnect && thread % 3 === 0) {
    const toolCallId = `call-${runId}`

    if (offset === 2) {
      return { _tag: 'TaskDelegated', runId, toolCallId, worker: 'worker', task: 'Check' }
    }

    if (offset === 3) {
      return { _tag: 'TaskFinished', runId, toolCallId }
    }
  }

  return {
    _tag: 'ItemCompleted',
    runId,
    responseId: `response-${runId}`,
    item: { _tag: 'AssistantText', text: responseText },
  }
}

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
                : runItem(thread, offset, runId)

        insertEvent.run(id, index + 1, JSON.stringify(payload), index + 1)
      }
    }
  })()

  const count = database.query('SELECT COUNT(*) FROM thread_events').values()

  if (count[0]?.[0] !== threadCount * eventsPerThread) {
    throw new Error('Incorrect fixture size')
  }
}

const latency = (values: Array<number>) => {
  const sorted = values.toSorted((a, b) => a - b)

  return {
    p50: sorted[Math.ceil(sorted.length * 0.5) - 1],
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
    max: sorted.at(-1),
  }
}

const measure = Effect.fnUntraced(function* (filename: string, indexed: boolean) {
  const reader = yield* WorkspaceReader.pipe(Effect.provide(localWorkspace(filename)))
  const samples: Array<number> = []
  const cpu: Array<number> = []
  const taskScans: Array<number> = []
  const warmups = 2
  const reads = reconnect ? 40 : 5

  for (let index = 0; index < warmups + reads; index += 1) {
    if (reconnect) {
      const before = performance.now()
      const open = yield* readOpenTaskRuns(filename)
      const elapsed = performance.now() - before

      if (open.length !== 0) {
        return yield* Effect.die('Found an open task in a completed run')
      }

      if (index >= warmups) {
        taskScans.push(elapsed)
      }
    }

    const usage = process.cpuUsage()
    const start = performance.now()
    const { threads } = yield* reader.readWorkspace()
    const sample = performance.now() - start

    if (threads.length !== threadCount || threads.some(({ status }) => status !== 'Done')) {
      return yield* Effect.die('Unexpected workspace snapshot')
    }

    if (index >= warmups) {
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
      reads: samples.length,
      ...(reconnect
        ? { openTaskRunsMs: latency(taskScans), workspaceMs: latency(samples) }
        : { cpuMilliseconds: cpu, milliseconds: samples }),
    }),
  )
})

const measureWriterTurn = Effect.fnUntraced(function* (filename: string) {
  const store = yield* ThreadStore
  const id = ThreadId.make('lock-probe')
  const runId = RunId.make('probe')
  using blocker = new Database(filename)

  blocker.run('BEGIN IMMEDIATE')

  const attempt = store.append(id, { _tag: 'RunEnded', runId }).pipe(
    Effect.as('Committed' as const),
    Effect.catchIf(
      ({ cause }) => isSqlError(cause) && cause.reason._tag === 'LockTimeoutError',
      () => Effect.succeed('LockTimeout' as const),
    ),
    Effect.map((outcome) => ({ outcome, settledMs: performance.now() - start })),
  )

  const start = performance.now()
  const write = yield* Effect.forkChild(attempt, { startImmediately: true })

  yield* Effect.callback<void>((resume) => {
    setImmediate(() => resume(Effect.void))
  })

  const turnMs = performance.now() - start
  const pendingAtRelease = write.pollUnsafe() === undefined

  blocker.run('COMMIT')

  const { outcome, settledMs } = yield* Fiber.join(write)
  const saved = yield* store.read(id)

  if (
    outcome === 'Committed'
      ? saved.length !== 1 || saved[0]?._tag !== 'RunEnded' || saved[0].runId !== runId
      : saved.length !== 0
  ) {
    return yield* Effect.die('Write outcome disagrees with history')
  }

  yield* Console.log(
    JSON.stringify({ turnMs, pendingAtRelease, settledMs, outcome, saved: saved.length }),
  )
})

const benchmark = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-workspace-bench-' })
  const filename = join(directory, 'threads.sqlite')

  seed(filename)

  if (reconnect) {
    return yield* Effect.andThen(measure(filename, true), measureWriterTurn(filename)).pipe(
      Effect.provide(ThreadStore.sqlite(filename)),
      Effect.provide(threadDatabaseWorkers(filename)),
    )
  }

  yield* measure(filename, false)

  yield* Effect.asVoid(ThreadStore).pipe(Effect.provide(ThreadStore.sqlite(filename)))

  yield* measure(filename, true)
})

await Effect.runPromise(benchmark.pipe(Effect.scoped, Effect.provide(BunServices.layer)))
