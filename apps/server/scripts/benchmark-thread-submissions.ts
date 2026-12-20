import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { ModelProvider } from '@harness/agent-loop/model-provider'
import { serverDatabase, threadDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, ThreadId } from '@harness/contracts/ids'
import { threadRunIsLive } from '@harness/thread-runtime/thread-runtime'
import { Console, Context, Effect, FileSystem, Latch, Layer, Result, Stream } from 'effect'
import { Command, Flag } from 'effect/cli'
import type { SqlClient } from 'effect/sql'

import {
  assistantText,
  responseEnded,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { ThreadExecution, threadExecutionLayer } from '../src/thread-execution.ts'
import { localWorkspace, WorkspaceReader } from '../src/workspace.ts'
import { benchmarkTools } from './agent-loop-tools.ts'
import { percentile, round } from './agent-loop-turn-metrics.ts'
import { benchmarkModel } from './agent-loop-workload.ts'
import { memoryBytes, memoryMetric } from './benchmark-memory.ts'

const count = (name: string, fallback: number, min = 1) =>
  Flag.Int(name).pipe(
    Flag.filter(
      (value) => Number.isSafeInteger(value) && value >= min,
      () => `--${name} requires an integer of at least ${min}`,
    ),
    Flag.withDefault(fallback),
  )

const options = {
  threads: count('threads', 64).pipe(Flag.withDescription('Number of distinct threads to submit.')),
  concurrency: count('concurrency', 32).pipe(
    Flag.withDescription('Maximum submissions waiting for receipts.'),
  ),
  reads: count('reads', 0, 0).pipe(
    Flag.withDescription(
      'Hold the provider for this many workspace reads per phase. Zero replies immediately.',
    ),
  ),
}

const makeInputs = (threads: number) =>
  Array.from({ length: threads }, (_, index) => ({
    id: ThreadId.make(`actor-${index}`),
    inputId: InputId.make(`input-${index}`),
    text: `Start ${index}`,
  }))

type Inputs = ReturnType<typeof makeInputs>

const distribution = (samples: ReadonlyArray<number>) => ({
  n: samples.length,
  p50: round(percentile(samples, 0.5)),
  p95: round(percentile(samples, 0.95)),
  p99: round(percentile(samples, 0.99)),
  max: round(percentile(samples, 1)),
})

const elapsed = (start: number) => round(performance.now() - start)

const heldProvider = Effect.fnUntraced(function* (threads: number, reads: number) {
  const ready = yield* Latch.make()
  const release = yield* Latch.make(reads === 0)
  const called = new Set<ThreadId>()

  const layer = Layer.succeed(ModelProvider, {
    models: [benchmarkModel],
    stream: ({ threadId }) => {
      if (called.has(threadId)) {
        throw new Error(`Repeated request for ${threadId}`)
      }

      called.add(threadId)

      if (called.size === threads) {
        ready.openUnsafe()
      }

      return Stream.unwrap(
        Effect.as(release.await, Stream.make(assistantText('Done'), responseEnded())),
      )
    },
  })

  return { ready: ready.await, release: release.open, layer, called }
})

type Provider = Effect.Success<ReturnType<typeof heldProvider>>

const verifyEvents = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  provider: Provider,
  inputs: Inputs,
) {
  const rows = yield* sql<{
    readonly id: string
    readonly sequence: number
    readonly tag: string
    readonly inputId: string | null
    readonly runId: string | null
    readonly text: string | null
    readonly answer: string | null
    readonly failure: string | null
  }>`SELECT thread_id AS id, sequence, json_extract(payload, '$._tag') AS tag,
     json_extract(payload, '$.inputId') AS inputId, json_extract(payload, '$.runId') AS runId,
     json_extract(payload, '$.text') AS text, json_extract(payload, '$.item.text') AS answer,
     json_extract(payload, '$.failure') AS failure
     FROM thread_events ORDER BY thread_id, sequence`

  const histories = Map.groupBy(rows, ({ id }) => id)

  for (const { id, inputId, text } of inputs) {
    const events = histories.get(id) ?? []
    const run = events[1]?.runId

    const expected = [
      [1, 'InputQueued', null, inputId, text, null, null],
      [2, 'InputAccepted', run, inputId, null, null, null],
      [3, 'ItemCompleted', run, null, null, 'Done', null],
      [4, 'ResponseEnded', run, null, null, null, null],
      [5, 'RunEnded', run, null, null, null, null],
    ]

    const saved = events.map((row) => [
      row.sequence,
      row.tag,
      row.runId,
      row.inputId,
      row.text,
      row.answer,
      row.failure,
    ])

    if (!provider.called.has(id) || !run || !Bun.deepEquals(saved, expected)) {
      return yield* Effect.die(new Error(`Incomplete or incorrect run for ${id}`))
    }
  }

  if (provider.called.size !== inputs.length || histories.size !== inputs.length) {
    return yield* Effect.die(new Error('Unexpected provider request or event'))
  }

  return rows.length
})

const checkList =
  (
    workspace: WorkspaceReader['Service'],
    inputs: Inputs,
    rejected: ReadonlyMap<ThreadId, string>,
  ) =>
  (status: 'Running' | 'Done', change?: { readonly id: ThreadId; readonly recordedAt: number }) =>
    Effect.gen(function* () {
      const start = performance.now()
      const result = yield* workspace.readWorkspace()
      const ms = performance.now() - start
      const byId = new Map(result.threads.map((row) => [row.id, row]))

      if (
        result.threads.length !== inputs.length ||
        inputs.some(({ id }) => byId.get(id)?.status !== (rejected.has(id) ? 'Idle' : status))
      ) {
        return yield* Effect.die(
          new Error(`Unexpected membership or status in the ${status} workspace`),
        )
      }

      if (change && byId.get(change.id)?.lastActivityAt !== change.recordedAt) {
        return yield* Effect.die(new Error(`Stale activity time for ${change.id}`))
      }

      return ms
    })

const inspect = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  verify: ReturnType<typeof checkList>,
  reads: number,
  inputs: Inputs,
) {
  const firstMs = round(yield* verify('Running'))
  const unchanged = []
  const changed = []

  for (let index = 0; index < reads; index++) {
    unchanged.push(yield* verify('Running'))
  }

  for (let index = 0; index < reads; index++) {
    const input = inputs[index % inputs.length]

    if (!input) {
      return yield* Effect.die(new Error('Missing sample thread'))
    }

    const { id } = input
    const recordedAt = 1_800_000_000_000 + index

    yield* sql`UPDATE thread_events SET recorded_at = ${recordedAt}
      WHERE thread_id = ${id} AND sequence = 2`

    changed.push(yield* verify('Running', { id, recordedAt }))
  }

  return { firstMs, unchangedMs: distribution(unchanged), changedMs: distribution(changed) }
})

const exercise = Effect.fnUntraced(function* (
  database: string,
  directory: string,
  cwd: string,
  {
    threads,
    concurrency,
    reads,
  }: { readonly threads: number; readonly concurrency: number; readonly reads: number },
) {
  yield* Layer.build(ThreadStore.sqlite(database))

  const storage = yield* serverDatabase(database)

  if (!storage) {
    return yield* Effect.die(new Error('Missing database workers'))
  }

  const { sql } = storage.writer
  const { catalog, loop } = yield* benchmarkTools(database, 'code-mode')
  const provider = yield* heldProvider(threads, reads)
  const inputs = makeInputs(threads)

  yield* sql`INSERT INTO threads (id, cwd, system_prompt, model, thinking, speed)
    SELECT value, ${cwd}, 'Fixture system prompt.', ${benchmarkModel.id}, 'low', 'standard'
    FROM json_each(${JSON.stringify(inputs.map(({ id }) => id))})`

  const execution = Context.get(
    yield* Layer.build(
      threadExecutionLayer(
        database,
        () => provider.layer,
        catalog,
        directory,
        undefined,
        loop,
      ).pipe(Layer.provide(BunServices.layer)),
    ),
    ThreadExecution,
  )

  let probes = 0

  const probe: typeof threadRunIsLive = (path, id) => {
    probes++

    return threadRunIsLive(path, id)
  }

  const workspace = Context.get(
    yield* Layer.build(localWorkspace(database, catalog, undefined, probe)),
    WorkspaceReader,
  )

  const rejected = new Map<ThreadId, string>()
  const verify = checkList(workspace, inputs, rejected)

  const idle = execution.working.pipe(
    Stream.filter((working) => !working),
    Stream.runHead,
  )

  const initialBytes = memoryBytes()
  const cpu = process.cpuUsage()
  const start = performance.now()

  const receipts: Array<number> = []
  const submissions: Array<number> = []

  yield* Effect.forEach(
    inputs,
    (input) =>
      Effect.gen(function* () {
        const sent = performance.now()
        const result = yield* Effect.result(execution.submit(input))
        const returned = performance.now()

        if (Result.isFailure(result)) {
          rejected.set(input.id, result.failure.reason)

          return
        }

        if (result.success !== input.inputId) {
          return yield* Effect.die(new Error(`Wrong receipt for ${input.id}`))
        }

        receipts.push(returned - start)

        submissions.push(returned - sent)
      }),
    { concurrency, discard: true },
  )

  const submittedMs = elapsed(start)

  const active =
    reads === 0 || rejected.size > 0
      ? null
      : yield* Effect.gen(function* () {
          yield* provider.ready

          const readyMs = elapsed(start)
          const heldBytes = memoryBytes()
          const lists = yield* inspect(sql, verify, reads, inputs)

          return { readyMs, heldBytes, probes, ...lists }
        }).pipe(Effect.onError(() => provider.release))

  const released = performance.now()

  yield* provider.release

  yield* idle

  const settledMs = elapsed(start)
  const afterReleaseMs = elapsed(released)
  const used = process.cpuUsage(cpu)
  const settledBytes = memoryBytes()
  const finalListMs = round(yield* verify('Done'))
  const accepted = inputs.filter(({ id }) => !rejected.has(id))
  const events = yield* verifyEvents(storage.reader, provider, accepted)
  const reasons = Map.groupBy(rejected.values(), (reason) => reason)

  return {
    benchmark: 'thread-submissions',
    threads,
    concurrency,
    reads,
    accepted: receipts.length,
    rejected: Object.fromEntries(Array.from(reasons, ([reason, ids]) => [reason, ids.length])),
    receiptMs: distribution(receipts),
    submissionMs: distribution(submissions),
    submittedMs,
    active,
    settledMs,
    afterReleaseMs: active ? afterReleaseMs : null,
    turnsPerSecond: reads || rejected.size ? null : round((threads * 1000) / settledMs),
    cpuMs: round((used.user + used.system) / 1000),
    memoryMetric,
    initialBytes,
    settledBytes,
    finalListMs,
    events,
    requests: provider.called.size,
  }
})

const program = Command.make(
  'thread-submissions',
  options,
  Effect.fnUntraced(function* (config) {
    const fs = yield* FileSystem.FileSystem
    const temporary = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-submissions-' })
    const directory = yield* fs.realPath(temporary)
    const database = join(directory, 'threads.sqlite')
    const cwd = join(directory, 'project')

    yield* fs.makeDirectory(cwd)

    const result = yield* exercise(database, directory, cwd, config).pipe(
      Effect.provide(threadDatabaseWorkers(database)),
      Effect.scoped,
    )

    yield* Console.log(JSON.stringify(result))

    if (result.accepted !== config.threads) {
      process.exitCode = 1
    }
  }),
)

await Command.runWith(program, { version: '1' })(Bun.argv.slice(2)).pipe(
  Effect.scoped,
  Effect.provide(BunServices.layer),
  Effect.timeout('3 minutes'),
  Effect.runPromise,
)
