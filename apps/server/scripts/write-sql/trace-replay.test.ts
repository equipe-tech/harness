import { beforeAll, expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { serverDatabase, threadDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { CellId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Effect, Fiber, FileSystem } from 'effect'

import { turnCommits } from '../thread-history-workload.ts'
import { recordedWorker } from './recorded-worker.ts'
import type { Arm } from './thread-event-schema.ts'
import { replayTrace } from './trace-replay.ts'
import { loadTrace } from './writer-trace.ts'
import type { WriterTrace } from './writer-trace.ts'

const threads = [ThreadId.make('left'), ThreadId.make('right')]
const runId = RunId.make('cells')
const cellId = CellId.make('cell')
const started = { _tag: 'CellStarted', runId, cellId, toolCallId: ToolCallId.make('exec') } as const
const ended = { _tag: 'CellEnded', runId, cellId, status: 'Completed' } as const

const recordTurns = (filename: string, output: string) => {
  const Recorded = recordedWorker(output)

  return Effect.gen(function* () {
    const store = yield* ThreadStore
    const database = yield* serverDatabase(filename)

    if (database === undefined) {
      return yield* Effect.die('Expected a shared writer')
    }

    const together = <A, E>(work: (thread: ThreadId) => Effect.Effect<A, E>) =>
      Effect.forEach(threads, (thread) =>
        Effect.forkChild(work(thread), { startImmediately: true }),
      ).pipe(
        (forks) => Effect.andThen(database.writer.sql.reserve, forks),
        Effect.scoped,
        Effect.flatMap(Fiber.joinAll),
      )

    for (const turn of [1, 2]) {
      for (const { events } of turnCommits(turn)) {
        yield* together((thread) => store.appendBatch(thread, events))
      }
    }

    yield* together((thread) => store.startCell(thread, started))

    yield* together((thread) =>
      store.commitCell(thread, ended, [['key', '1']], new SharedArrayBuffer(4)),
    )

    yield* database.writer
      .sql`UPDATE thread_cell_values SET entries = '[]' WHERE thread_id = 'left'`
  }).pipe(
    Effect.provide(ThreadStore.sqlite(filename)),
    Effect.provide(threadDatabaseWorkers(filename, (url) => new Recorded(url))),
  )
}

const inDirectory = <A, E>(
  run: (directory: string) => Effect.Effect<A, E, FileSystem.FileSystem>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    return yield* run(yield* fs.makeTempDirectoryScoped())
  }).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

const replay = (trace: WriterTrace, arm: Arm) =>
  inDirectory((directory) =>
    Effect.tryPromise(() =>
      replayTrace(trace, join(directory, 'replay.sqlite'), {
        arm,
        probe: 'statements',
        checkpoint: 'split',
        synchronous: 'default',
        rollbacks: 2,
      }),
    ).pipe(Effect.catchTag('UnknownError', ({ cause }) => Effect.die(cause))),
  )

let trace: WriterTrace

beforeAll(async () => {
  trace = await inDirectory((directory) =>
    Effect.gen(function* () {
      const output = join(directory, 'writer.trace')

      yield* recordTurns(join(directory, 'threads.sqlite'), output)

      return loadTrace(output)
    }),
  )
}, 35_000)

test('a replay of recorded writer requests rebuilds every table and rolls back only its probe', async () => {
  const result = await replay(trace, 'product')

  expect(result.equivalence).toEqual({ divergent_tables: [], statements_differ: 0 })

  expect(result.workload.warm).toMatchObject({
    groups: 6,
    shared_groups: 6,
    largest_group: 2,
    writer_statements: 1,
  })

  expect(result.rollback?.measures.rollback_to?.count).toBe(4)
})

test('dropping the hinted indexes changes no table and dropping triggers reports the stale ones', async () => {
  const indexes = await replay(trace, 'no-indexes')

  const neither = await replay(trace, 'neither')

  expect(indexes.schema.partial_json_indexes).toBe(0)

  expect(indexes.equivalence.divergent_tables).toEqual([])

  expect(neither.equivalence.divergent_tables).toContain('thread_workspace_state')
})

test('a replay that saves other events than the recorded writer fails', async () => {
  const [first, ...rest] = trace.steps

  const changed = {
    ...trace,
    steps: first?._tag === 'Append' ? [{ ...first, group: first.group.slice(1) }, ...rest] : [],
  }

  await expect(replay(changed, 'product')).rejects.toThrow('not equivalent')
})
