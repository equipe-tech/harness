import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { ThreadId } from '@harness/contracts/ids'
import { Effect, FileSystem } from 'effect'

import { agentLoopWorkers, makeAppendCounter } from './agent-loop-database.ts'
import { makeTurnWindow, summarizeWindow } from './agent-loop-turn-metrics.ts'
import { historyOf, seedDatabase } from './thread-history-workload.ts'

const turn = (events: number) => ({
  events,
  wallMs: 1,
  cpuMs: 1,
  providerMs: 0,
  requests: 2,
  maxInputTokens: 100,
  phases: [],
  admissionPhases: [],
  toolPhases: [],
})

test('a shared append counts once across threads and excludes rejected members and prior phases', () => {
  const counter = makeAppendCounter()
  const first = { sequence: 1, recordedAt: 1 }
  const second = { sequence: 2, recordedAt: 1 }
  const single = { _tag: 'Committed', receipts: [first] } as const

  const rejected = {
    _tag: 'Rejected',
    error: { operation: 'execute', message: 'Rejected' },
  } as const

  counter.observe({ _tag: 'Append', id: 1, value: [single] })

  const finish = counter.begin()

  counter.observe({ _tag: 'Append', id: 2, value: [rejected] })

  counter.observe({ _tag: 'Query', id: 3, value: [] })

  counter.observe({
    _tag: 'Append',
    id: 4,
    value: [single, rejected, { _tag: 'Committed', receipts: [first, second] }],
  })

  expect(summarizeWindow([turn(1), turn(2)], finish(3))).toMatchObject({
    window: 2,
    committed_events: 3,
    append_commits: 1,
    commits_per_turn: 0.5,
    events_per_commit: 3,
  })

  expect(() => finish(4)).toThrow(Error)
})

test('turn checkpoints divide window totals and separate the first resumed turn', () => {
  const window = makeTurnWindow(3)

  window.add(turn(9), 6)

  expect(window.snapshot(true)).toMatchObject({ window: 1, committed_events: 9, append_commits: 6 })

  window.add(turn(3), 1)

  window.add(turn(5), 3)

  expect(window.snapshot(true)).toMatchObject({
    window: 2,
    committed_events: 8,
    append_commits: 4,
    commits_per_turn: 2,
    events_per_commit: 2,
    resume_first_turn: { committed_events: 9, append_commits: 6, events_per_commit: 1.5 },
  })

  window.add(turn(4), 2)

  expect(window.snapshot(true)).toMatchObject({
    window: 3,
    committed_events: 12,
    append_commits: 6,
    events_per_commit: 2,
    resume_first_turn: { committed_events: 9, append_commits: 6 },
  })

  expect(window.snapshot(false)).toMatchObject({
    window: 3,
    committed_events: 12,
    append_commits: 6,
    resume_first_turn: null,
  })
})

test('tail counters separate anchor checks from rows fetched after the anchor', () => {
  const counter = makeAppendCounter()
  const anchor = { sequence: 1, revision: 0, schema: 1, payload: null }
  const row = { ...anchor, sequence: 2, payload: '{}' }
  const snapshot = counter.measureReads()

  counter.reader({ _tag: 'Query', id: 1, value: [anchor] })

  const next = counter.measureReads()

  counter.reader({
    _tag: 'Lookups',
    id: 2,
    value: [
      { _tag: 'Rows', value: [row] },
      { _tag: 'Rows', value: [anchor, row] },
    ],
  })

  expect(snapshot()).toEqual({ history_tail_checks: 2, history_tail_payload_rows: 1 })
  expect(next()).toEqual({ history_tail_checks: 1, history_tail_payload_rows: 1 })
})

test('worker tail metrics exclude the cold load and count an external append on the warm read', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const cwd = yield* fs.makeTempDirectoryScoped()
    const filename = join(cwd, 'threads.sqlite')
    const id = ThreadId.make('measured')
    const counter = makeAppendCounter()

    seedDatabase(filename, cwd, [{ id, payloads: historyOf(2, 1) }])

    yield* ThreadStore.use((store) =>
      Effect.gen(function* () {
        const cold = counter.measureReads()

        expect(yield* store.readForRun(id)).toHaveLength(2)
        expect(cold()).toEqual({ history_tail_checks: 0, history_tail_payload_rows: 0 })

        using external = new Database(filename)

        external.run(
          'INSERT INTO thread_events (thread_id, sequence, payload, recorded_at) VALUES (?, 3, ?, 1)',
          [id, JSON.stringify({ _tag: 'RunEnded', runId: 'run-10000' })],
        )

        const warm = counter.measureReads()

        expect(yield* store.readForRun(id)).toHaveLength(3)
        expect(warm()).toEqual({ history_tail_checks: 1, history_tail_payload_rows: 1 })
      }),
    ).pipe(
      Effect.provide(ThreadStore.sqlite(filename)),
      Effect.provide(agentLoopWorkers(filename, counter)),
    )
  }).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  ))
