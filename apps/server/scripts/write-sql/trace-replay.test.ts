import { beforeAll, expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { savedWaits } from '@harness/agent-loop/background-waits'
import { serverDatabase, threadDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { CellId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Effect, Fiber, FileSystem } from 'effect'
import type { SqlClient } from 'effect/sql'

import { recordRunEnd } from '../../../../packages/agent-loop/src/run-end.ts'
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

const refused = ['first', 'second', 'third'].map(
  (id) =>
    ({
      _tag: 'ToolCallStarted',
      runId: RunId.make('refused-run'),
      toolCallId: ToolCallId.make(id),
    }) as const,
)

const bytes = new Uint8Array([9, 1, 2, 3, 9]).buffer

const bindings = [
  new DataView(bytes, 1, 3),
  new Uint16Array([513, 1027]),
  new Uint8Array(bytes, 2, 2),
  new Date(1_800_000_000_000),
  bytes,
  undefined,
]

const schemaCookie = (sql: SqlClient.SqlClient) =>
  Effect.map(
    sql<{ readonly schema: number }>`SELECT schema_version AS schema FROM pragma_schema_version`,
    ([row]) => row?.schema ?? 0,
  )

const recordTurns = (filename: string, output: string, finalCheckpoint = false) => {
  const { worker: Recorded, finish } = recordedWorker(output)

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

    const { sql } = database.writer

    if (finalCheckpoint) {
      yield* sql`CREATE TABLE scratch (body BLOB)`
    }

    yield* sql`CREATE UNIQUE INDEX refuse_repeat ON thread_events (thread_id, recorded_at)
      WHERE instr(payload, 'refused-run') > 0`

    for (const turn of [1, 2]) {
      for (const { events } of turnCommits(turn)) {
        yield* together((thread) => store.appendBatch(thread, events))
      }
    }

    yield* together((thread) => store.startCell(thread, started))

    yield* together((thread) =>
      store.commitCell(thread, ended, [['key', '1']], new SharedArrayBuffer(4)),
    )

    yield* together((thread) =>
      Effect.exit(store.commitCell(thread, ended, [], new SharedArrayBuffer(4))),
    )

    yield* together((thread) =>
      Effect.exit(
        store.appendBatch(
          thread,
          [{ _tag: 'ToolCallStarted', runId, toolCallId: ToolCallId.make('late') }],
          undefined,
          thread === 'left' ? undefined : { threadId: thread, after: 0, tags: ['RunEnded'] },
        ),
      ),
    )

    yield* together((thread) =>
      Effect.exit(store.appendBatch(thread, thread === 'left' ? refused : refused.slice(0, 1))),
    )

    yield* sql`UPDATE thread_cell_values SET entries = '[]' WHERE thread_id = 'left'`

    yield* sql`
      INSERT INTO thread_history_revisions (thread_id, revision, checkpoint, checksum)
      SELECT 'left', 0, 'saved', 'sum'
      WHERE (SELECT schema_version FROM pragma_schema_version) = ${yield* schemaCookie(sql)}
      ON CONFLICT (thread_id) DO UPDATE SET checkpoint = excluded.checkpoint, checksum = excluded.checksum
      RETURNING revision
    `

    for (const [index, value] of bindings.entries()) {
      yield* sql.unsafe(
        'INSERT INTO thread_history_revisions (thread_id, revision, checkpoint) VALUES (?, 1, ?)',
        [`binding-${index}`, value],
      )
    }

    if (finalCheckpoint) {
      yield* sql`INSERT INTO scratch VALUES (zeroblob(1100 * 4096))`
    }
  }).pipe(
    Effect.provide(ThreadStore.sqlite(filename)),
    Effect.provide(threadDatabaseWorkers(filename, (url) => new Recorded(url))),
    Effect.andThen(finish),
    Effect.asVoid,
  )
}

const waitingRun = RunId.make('waiting')

const openedWait = (id: number) =>
  ({
    _tag: 'CommandSessionOpened',
    runId: waitingRun,
    sessionId: id,
    background: {
      id,
      name: 'Deploy',
      command: 'true',
      completion: 'resume',
      status: 'running',
      startedAt: 1,
      lastLine: '',
    },
  }) as const

const recordReleasedWait = (filename: string, output: string) => {
  const { worker: Recorded, finish } = recordedWorker(output)
  const thread = ThreadId.make('waits')

  return Effect.gen(function* () {
    const store = yield* ThreadStore
    const database = yield* serverDatabase(filename)

    if (database === undefined) {
      return yield* Effect.die('Expected a shared writer')
    }

    yield* recordRunEnd(store, thread, RunId.make('cold'), [])

    yield* store.appendBatch(thread, [openedWait(1), openedWait(2)])

    let released = false

    const racing = ThreadStore.of({
      ...store,
      backgroundWaits: (id) =>
        Effect.tap(store.backgroundWaits(id), () => {
          const ids = released ? [] : [1]

          released = true

          return savedWaits(database.writer.sql).release(id, ids).pipe(Effect.orDie)
        }),
    })

    yield* recordRunEnd(racing, thread, waitingRun, [], undefined, [
      { _tag: 'ProviderAccountChanged', runId: waitingRun },
    ])
  }).pipe(
    Effect.provide(ThreadStore.sqlite(filename)),
    Effect.provide(threadDatabaseWorkers(filename, (url) => new Recorded(url))),
    Effect.andThen(finish),
    Effect.asVoid,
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

const replay = (trace: WriterTrace, arm: Arm, rollbacks = 2) =>
  inDirectory((directory) =>
    Effect.tryPromise(() =>
      replayTrace(trace, join(directory, 'replay.sqlite'), {
        arm,
        probe: 'statements',
        checkpoint: 'split',
        synchronous: 'default',
        rollbacks,
      }),
    ).pipe(Effect.catchTag('UnknownError', ({ cause }) => Effect.die(cause))),
  )

const withRequestedTurns = (recorded: WriterTrace, turns: string): WriterTrace => ({
  ...recorded,
  manifest: { ...recorded.manifest, arguments: ['--threads', '2', '--turns', turns] },
})

const capture = (record: typeof recordTurns) =>
  inDirectory((directory) =>
    Effect.gen(function* () {
      const output = join(directory, 'writer.trace')

      yield* record(join(directory, 'threads.sqlite'), output)

      return loadTrace(output)
    }),
  )

let trace: WriterTrace
let retried: WriterTrace
let checkpoint: WriterTrace

beforeAll(async () => {
  trace = await capture(recordTurns)

  retried = await capture(recordReleasedWait)

  checkpoint = await capture((filename, output) => recordTurns(filename, output, true))
}, 35_000)

test('a replay of recorded writer requests rebuilds every table and rolls back only its probe', async () => {
  const result = await replay(trace, 'product')

  expect(result.equivalence).toEqual({ divergent_tables: [], statements_differ: 0 })

  expect(result.workload.warm).toMatchObject({
    groups: 9,
    shared_groups: 9,
    largest_group: 2,
    writer_statements: 9,
  })
})

test('a final writer statement records its committed frames and split checkpoint', async () => {
  expect(checkpoint.steps.at(-1)).toMatchObject({
    _tag: 'Query',
    text: 'INSERT INTO scratch VALUES (zeroblob(1100 * 4096))',
    failed: false,
  })

  const { phases, equivalence } = await replay(checkpoint, 'product', 0)

  expect(equivalence).toEqual({ divergent_tables: [], statements_differ: 0 })
  expect(phases.cold.measures).not.toHaveProperty('checkpoint')
  expect(phases.warm.measures.checkpoint?.count).toBe(1)
  expect(phases.warm.wal_frames).toBeGreaterThan(1100)
})

test('insert timing covers failed attempts and leaves out inserts the writer skipped', async () => {
  const { phases } = await replay(trace, 'product', 0)

  expect(phases.warm.inserts).toEqual({ attempted: 34, failed: 1, skipped: 4 })

  expect(phases.warm.measures.insert?.count).toBe(34)
})

test('rollback samples come only from members that the writer committed', async () => {
  const { rollback } = await replay(trace, 'product', 100)

  expect(rollback).toMatchObject({ groups: 8, members: 16, events: 52 })

  expect(rollback?.measures.insert?.count).toBe(52)

  expect(rollback?.measures.rollback_to?.count).toBe(16)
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

test('a trigger-free replay rejects changed events even when every receipt matches', async () => {
  const changed: WriterTrace = {
    ...trace,
    steps: [
      ...trace.steps,
      {
        _tag: 'Query',
        text: 'UPDATE thread_events SET recorded_at = recorded_at + 1',
        params: [],
        safeIntegers: false,
        failed: false,
      },
    ],
  }

  await expect(replay(changed, 'neither')).rejects.toThrow(
    /0 append outcomes and 0 statements differ, tables .*thread_events/u,
  )
})

test('a capture that ended before its requested turns cannot be replayed', async () => {
  const complete = await replay(withRequestedTurns(trace, '1'), 'product')

  expect(complete.equivalence.divergent_tables).toEqual([])

  await expect(replay(withRequestedTurns(trace, '2'), 'product')).rejects.toThrow(
    'asked for 3 turns on 2 threads',
  )
})

test('a run end retried after a wait was released replays its guards as one completed turn', async () => {
  expect(retried.steps.slice(-2)).toMatchObject([
    { group: [{ unless: { waits: [1, 2] } }], outcomes: [{ _tag: 'Superseded' }] },
    {
      group: [{ unless: { waits: [2] } }],
      outcomes: [{ _tag: 'Committed', receipts: [{ sequence: 4 }, { sequence: 5 }] }],
    },
  ])

  const { equivalence, phases } = await replay(
    { ...retried, manifest: { ...retried.manifest, arguments: ['--turns', '2'] } },
    'product',
  )

  expect(equivalence).toEqual({ divergent_tables: [], statements_differ: 0 })

  expect(phases.warm.inserts).toEqual({ attempted: 4, failed: 0, skipped: 2 })

  expect(phases.warm.measures.auxiliary?.count).toBe(2)
})

test('a changed statement status fails even when all tables match', async () => {
  const changed: WriterTrace = {
    ...trace,
    steps: [
      ...trace.steps,
      { _tag: 'Query', text: 'SELECT 1', params: [], safeIntegers: false, failed: true },
    ],
  }

  await expect(replay(changed, 'product', 0)).rejects.toThrow(
    '0 append outcomes and 1 statements differ, tables match',
  )
})

test('a replay never overwrites an existing destination', () =>
  inDirectory((directory) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const file = join(directory, 'replay.sqlite')

      yield* fs.writeFileString(file, 'keep')

      yield* Effect.promise(() =>
        expect(
          replayTrace(trace, file, {
            arm: 'product',
            probe: 'transaction',
            checkpoint: 'auto',
            synchronous: 'default',
            rollbacks: 0,
          }),
        ).rejects.toThrow(),
      )

      expect(yield* fs.readFileString(file)).toBe('keep')
    }),
  ))
