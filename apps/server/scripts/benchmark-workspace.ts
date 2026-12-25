import { Database } from 'bun:sqlite'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { threadDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { readOpenTaskRuns, ThreadStore } from '@harness/agent-loop/thread-store'
import { RunId, ThreadId } from '@harness/contracts/ids'
import type { Workspace } from '@harness/contracts/workspace-rpc'
import { Console, Effect, Fiber, FileSystem, Latch, Stream } from 'effect'
import { isSqlError } from 'effect/sql/SqlError'
import { TestClock } from 'effect/testing'

import { makeThreadChanges } from '../src/thread-changes.ts'
import { makeWorkspaceWatch } from '../src/workspace-watch.ts'
import { localWorkspace, WorkspaceReader } from '../src/workspace.ts'
import { memoryBytes, memoryMetric } from './benchmark-memory.ts'

const longRuns = Bun.argv.includes('--long-runs')
const reconnect = Bun.argv.includes('--reconnect')
const reactive = Bun.argv.includes('--reactive')

if ([longRuns, reconnect, reactive].filter(Boolean).length > 1) {
  throw new Error('Choose one workspace fixture')
}

const reconnectFixture = reconnect || reactive

const { threadCount, eventsPerThread, eventsPerRun, responseText } = reconnectFixture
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
  if (reconnectFixture && thread % 3 === 0) {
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
    CREATE TABLE projects (path TEXT PRIMARY KEY, name TEXT, removed_at INTEGER) WITHOUT ROWID;
    CREATE TABLE threads (
      id TEXT PRIMARY KEY, cwd TEXT, model TEXT, thinking TEXT, read_sequence INTEGER NOT NULL DEFAULT 0,
      project TEXT, coordinator TEXT, account TEXT, archived_at INTEGER, title TEXT, pinned_at INTEGER
    ) WITHOUT ROWID;
    CREATE TABLE thread_events (
      thread_id TEXT, sequence INTEGER, payload TEXT, recorded_at INTEGER, PRIMARY KEY (thread_id, sequence)
    ) WITHOUT ROWID;
  `)

  const insertThread = database.prepare(
    "INSERT INTO threads (id, cwd, model, thinking, read_sequence) VALUES (?, '/project', 'gpt-6.2-sol', 'medium', 0)",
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
    ...(reactive && { p99: sorted[Math.ceil(sorted.length * 0.99) - 1] }),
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

const checkSnapshot = ({ threads }: Workspace, expected: 'Done' | 'Idle') => {
  if (
    threads.length !== threadCount ||
    threads.find(({ id }) => id === 'thread-0')?.status !== expected ||
    threads.some(({ id, status }) => id !== 'thread-0' && status !== 'Done')
  ) {
    throw new Error(`Unexpected workspace snapshot, expected thread-0 to be ${expected}`)
  }
}

const startScenario = (scenario: string, ipc: Map<string, number>) => {
  ipc.clear()

  const before = memoryBytes()
  const usage = process.cpuUsage()

  return (samples: Array<number>, metrics: Record<string, number>) => {
    const { user, system } = process.cpuUsage(usage)
    const after = memoryBytes()

    return Console.log(
      JSON.stringify({
        scenario,
        reads: samples.length,
        ...metrics,
        workspaceMs: samples.length === 0 ? null : latency(samples),
        cpuMs: (user + system) / 1000,
        memoryMetric,
        memoryBytes: { before, after },
        fullSnapshots: ipc.get('fullSnapshots') ?? 0,
        workerRequests: Object.fromEntries(
          Array.from(ipc).filter(([key]) => key !== 'fullSnapshots'),
        ),
      }),
    )
  }
}

const timedRead = Effect.fnUntraced(function* (reader: WorkspaceReader['Service']) {
  const start = performance.now()
  const snapshot = yield* reader.readWorkspace()

  return { snapshot, elapsed: performance.now() - start }
})

const measureIdle = Effect.fnUntraced(function* (ipc: Map<string, number>) {
  const reader = yield* WorkspaceReader
  const settled = yield* Latch.make(true)
  const samples: Array<number> = []

  const readWorkspace = () =>
    Effect.gen(function* () {
      yield* settled.close

      const { snapshot, elapsed } = yield* timedRead(reader)

      checkSnapshot(snapshot, 'Done')

      samples.push(elapsed)

      return snapshot
    }).pipe(Effect.ensuring(settled.open))

  if (!reader.idle) {
    return yield* Effect.die('Missing idle workspace monitor')
  }

  const watch = yield* makeWorkspaceWatch(
    { readWorkspace, idle: { isSettled: reader.idle.isSettled, subscribe: () => Effect.void } },
    makeThreadChanges(),
  )

  const pull = yield* Stream.toPull(watch)

  yield* pull

  samples.length = 0

  const next = yield* Effect.forkChild(pull, { startImmediately: true })
  const report = startScenario('idle', ipc)
  const ticks = 60

  for (let tick = 0; tick < ticks; tick++) {
    yield* TestClock.adjust('5 seconds')

    yield* settled.await
  }

  if (next.pollUnsafe() !== undefined) {
    return yield* Effect.die('Unexpected workspace update while idle')
  }

  yield* report(samples, { ticks, simulatedSeconds: ticks * 5 })
})

const measureAppends = Effect.fnUntraced(function* (ipc: Map<string, number>) {
  const store = yield* ThreadStore
  const id = ThreadId.make('thread-0')
  const runId = RunId.make('append-probe')
  const samples: Array<number> = []

  ipc.clear()

  for (let index = 1; index <= 100; index++) {
    const start = performance.now()
    const event = yield* store.append(id, { _tag: 'RunEnded', runId })

    samples.push(performance.now() - start)

    if (event.sequence !== eventsPerThread + index) {
      return yield* Effect.die('Unexpected append receipt')
    }
  }

  const requests = Object.fromEntries(ipc)
  const history = yield* store.read(id)

  if (history.length !== eventsPerThread + samples.length) {
    return yield* Effect.die('Unexpected committed history length')
  }

  yield* Console.log(
    JSON.stringify({
      scenario: 'append',
      commits: samples.length,
      appendMs: latency(samples),
      workerRequests: requests,
    }),
  )
})

const measureReactive = Effect.fnUntraced(function* (filename: string, ipc: Map<string, number>) {
  const reader = yield* WorkspaceReader
  using external = new Database(filename)

  external.run('CREATE TABLE unrelated_commits (id INTEGER PRIMARY KEY)')

  const unrelated = external.prepare('INSERT INTO unrelated_commits DEFAULT VALUES')
  const mark = external.prepare("UPDATE threads SET read_sequence = ? WHERE id = 'thread-0'")

  const warmups = yield* Effect.replicateEffect(reader.readWorkspace(), 2, { concurrency: 2 })

  for (const snapshot of warmups) {
    checkSnapshot(snapshot, 'Done')
  }

  yield* Console.log(JSON.stringify({ threads: threadCount, eventsPerThread, eventsPerRun }))

  const run = Effect.fnUntraced(function* (
    scenario: 'warm' | 'unrelated' | 'readSequence',
    concurrency: 1 | 10,
  ) {
    const samples: Array<number> = []
    const report = startScenario(scenario, ipc)
    const batches = 100
    let commits = 0
    let readCpuMs = 0

    for (let index = 0; index < batches; index++) {
      const marked = scenario === 'readSequence' && index % 2 === 0

      if (scenario === 'unrelated') {
        commits += unrelated.run().changes
      } else if (scenario === 'readSequence') {
        commits += mark.run(marked ? eventsPerThread : 0).changes
      }

      const usage = process.cpuUsage()
      const results = yield* Effect.replicateEffect(timedRead(reader), concurrency, { concurrency })
      const { user, system } = process.cpuUsage(usage)

      readCpuMs += (user + system) / 1000

      for (const { snapshot, elapsed } of results) {
        checkSnapshot(snapshot, marked ? 'Idle' : 'Done')

        samples.push(elapsed)
      }
    }

    yield* report(samples, { batches, concurrency, commits, readCpuMs })
  })

  yield* run('warm', 1)

  yield* run('warm', 10)

  yield* measureIdle(ipc).pipe(
    Effect.scoped,
    Effect.provide(TestClock.layer()),
    Effect.timeout('30 seconds'),
  )

  yield* run('unrelated', 1)

  yield* run('unrelated', 10)

  yield* run('readSequence', 1)

  yield* run('readSequence', 10)

  yield* measureAppends(ipc)
})

const reactiveBenchmark = (filename: string) => {
  const ipc = new Map<string, number>()

  class CountingWorker extends Worker {
    constructor(url: URL) {
      super(url)

      this.addEventListener('message', ({ data }: MessageEvent<{ readonly _tag: string }>) => {
        if (data._tag === 'WorkspaceSnapshot') {
          ipc.set('fullSnapshots', (ipc.get('fullSnapshots') ?? 0) + 1)
        }
      })
    }

    override postMessage(message: { readonly _tag: string }) {
      super.postMessage(message)

      ipc.set(message._tag, (ipc.get(message._tag) ?? 0) + 1)
    }
  }

  return measureReactive(filename, ipc).pipe(
    Effect.provide(localWorkspace(filename)),
    Effect.provide(ThreadStore.sqlite(filename)),
    Effect.provide(threadDatabaseWorkers(filename, (url) => new CountingWorker(url))),
  )
}

const benchmark = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-workspace-bench-' })
  const filename = join(directory, 'threads.sqlite')

  seed(filename)

  if (reactive) {
    return yield* reactiveBenchmark(filename)
  }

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
