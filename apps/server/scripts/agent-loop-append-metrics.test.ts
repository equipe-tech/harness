import { expect, test } from 'bun:test'

import { makeAppendCounter } from './agent-loop-database.ts'
import { makeTurnWindow, summarizeWindow } from './agent-loop-turn-metrics.ts'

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
