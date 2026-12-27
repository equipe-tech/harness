import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { threadDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { readInputReceiptEvents, ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import { ThreadSequence } from '@harness/contracts/thread-event'
import { Effect, FileSystem } from 'effect'
import { TestClock } from 'effect/testing'

import { makeAppendCounter } from './agent-loop-counter.ts'
import { agentLoopWorkers, saveSnapshot } from './agent-loop-database.ts'
import { makeTurnTimeline, makeTurnWindow, summarizeWindow } from './agent-loop-turn-metrics.ts'
import { historyOf, seedDatabase, turnCommits } from './thread-history-workload.ts'

const turn = (events: number, skew = 1) => {
  const submit = 100 + 10 * skew

  return {
    events,
    wallMs: 200 + 3 * skew,
    cpuMs: 1,
    providerMs: 0,
    requests: 2,
    maxInputTokens: 100,
    marks: {
      submit,
      InputQueued: submit + skew,
      InputAccepted: submit + 61 - skew,
      request_1: submit + 70 + 2 * skew,
      tool_finished: submit + 170 - skew,
      request_2: submit + 170 + 2 * skew,
    },
    phases: [],
    admissionPhases: [],
    toolPhases: [],
  }
}

test('turn windows rank elapsed times from matching marks within each turn', () => {
  const records = [
    turn(13, 30),
    ...Array.from({ length: 50 }, () => turn(13, 1)),
    ...Array.from({ length: 4 }, () => turn(13, 9)),
    ...Array.from({ length: 45 }, () => turn(13, 3)),
  ]

  const summary = summarizeWindow(records, 1300)

  expect(summary.turn_ms).toEqual({ mean: 207.53, p50: 203, p95: 209, p99: 227 })

  expect(summary.latency_ms).toEqual({
    queued: { mean: 2.51, p50: 1, p95: 3, p99: 9 },
    accepted: { mean: 58.49, p50: 58, p95: 60, p99: 60 },
    first_request: { mean: 75.02, p50: 72, p95: 76, p99: 88 },
    second_gap: { mean: 7.53, p50: 3, p95: 9, p99: 27 },
  })
})

test('the second request gap starts at the observed outer tool finish, not the nested reply', () => {
  let at = 0
  const timeline = makeTurnTimeline(() => at)
  const threadId = ThreadId.make('timeline')
  const events = turnCommits(1).flatMap((commit) => commit.events)

  timeline.start()

  for (const name of ['submit', 'thread_locked', 'thread_loaded', 'runtime_ready', 'run_tracked']) {
    timeline.mark(name)
  }

  for (const [index, event] of events.entries()) {
    if (event._tag === 'ToolCallFinished') {
      at = event.nested ? 10 : 15
    }

    if (event._tag === 'RunEnded') {
      timeline.mark('response_2')
    }

    timeline.observe({
      _tag: 'EventAppended',
      threadId,
      event: { ...event, sequence: ThreadSequence.make(index + 1), recordedAt: at },
    })

    if (event._tag === 'InputAccepted') {
      timeline.mark('request_1')
    }

    if (event._tag === 'ToolCallFinished' && !event.nested) {
      at = 20

      timeline.mark('request_2')
    }
  }

  timeline.mark('returned')

  const { problems, record } = timeline.finish(
    {
      turn: 1,
      requests: 2,
      maxInputTokens: 100,
      providerMs: 0,
      toolResult: undefined,
      inputTokens: [],
      providerTimes: [],
      failures: [],
    },
    { wallMs: 20, cpuMs: 1 },
    { codeMode: true, calls: 1 },
  )

  expect(problems).toEqual([])

  expect(summarizeWindow([record], 1).latency_ms.second_gap).toEqual({
    mean: 5,
    p50: 5,
    p95: 5,
    p99: 5,
  })
})

test('multi-call turns report submission latencies without a second request gap', () => {
  const summary = summarizeWindow([{ ...turn(21), requests: 3 }], 21)

  expect(summary.latency_ms).toMatchObject({
    queued: { mean: 1 },
    accepted: { mean: 60 },
    first_request: { mean: 72 },
  })

  expect(summary.latency_ms).not.toHaveProperty('second_gap')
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

  expect(snapshot()).toEqual({
    reader_query_round_trips: 2,
    reader_query_statements: 3,
    history_tail_checks: 2,
    history_tail_payload_rows: 1,
  })

  expect(next()).toEqual({
    reader_query_round_trips: 1,
    reader_query_statements: 2,
    history_tail_checks: 1,
    history_tail_payload_rows: 1,
  })
})

test('a warm benchmark run renews its history and checks new input without visiting a reader', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const filename = join(yield* fs.makeTempDirectoryScoped(), 'threads.sqlite')
    const id = ThreadId.make('measured')
    const inputId = InputId.make('new')
    const counter = makeAppendCounter()

    yield* ThreadStore.use((store) =>
      Effect.gen(function* () {
        yield* store.append(id, { _tag: 'RunEnded', runId: RunId.make('one') })

        yield* store.readForRun(id)

        const warm = counter.measureReads()

        yield* store.append(id, { _tag: 'RunEnded', runId: RunId.make('two') })

        const copy = yield* saveSnapshot(
          filename,
          yield* fs.makeTempDirectoryScoped(),
          'warm.sqlite',
        )

        using snapshot = new Database(copy, { readwrite: true })

        expect(snapshot.query('SELECT MAX(sequence) AS last FROM thread_events').get()).toEqual({
          last: 2,
        })

        yield* TestClock.adjust('4 minutes')

        expect(yield* store.readForRun(id)).toHaveLength(2)

        yield* TestClock.adjust('2 minutes')

        expect(yield* readInputReceiptEvents(filename, id, inputId)).toEqual([])

        expect(yield* store.readForFollow(id, 1)).toMatchObject([
          { runId: 'one' },
          { runId: 'two' },
        ])

        expect(warm()).toEqual({
          reader_query_round_trips: 0,
          reader_query_statements: 0,
          history_tail_checks: 0,
          history_tail_payload_rows: 0,
        })
      }),
    ).pipe(
      Effect.provide(ThreadStore.sqlite(filename)),
      Effect.provide(agentLoopWorkers(filename, counter)),
    )
  }).pipe(
    Effect.scoped,
    Effect.provide([BunFileSystem.layer, TestClock.layer()]),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  ))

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
        expect(cold()).toMatchObject({ history_tail_checks: 0, history_tail_payload_rows: 0 })

        using external = new Database(filename)

        external.run(
          'INSERT INTO thread_events (thread_id, sequence, payload, recorded_at) VALUES (?, 3, ?, 1)',
          [id, JSON.stringify({ _tag: 'RunEnded', runId: 'run-10000' })],
        )

        const warm = counter.measureReads()

        expect(yield* store.readForRun(id)).toHaveLength(3)

        expect(warm()).toEqual({
          reader_query_round_trips: 1,
          reader_query_statements: 1,
          history_tail_checks: 1,
          history_tail_payload_rows: 1,
        })
      }),
    ).pipe(
      Effect.provide(ThreadStore.sqlite(filename)),
      Effect.provide(agentLoopWorkers(filename, counter, threadDatabaseWorkers)),
    )
  }).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  ))
