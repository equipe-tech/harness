import { expect, test } from 'bun:test'

import { turnCoverage } from './turn-coverage.ts'

const marks = {
  submit: 2,
  InputQueued: 4,
  InputAccepted: 5,
  request_1: 6,
  tool_finished: 10,
  request_2: 20,
  returned: 24,
}

const left = { thread: 'left', turn: 2 }
const right = { thread: 'right', turn: 2 }

const plan = {
  request: 2,
  start: 9,
  end: 19,
  currentSpan: [9, 13],
  measurementSpans: [[12, 14]],
  cutSpans: [],
  messagesSpan: [16, 17],
}

const members = [
  { ...left, reply: 'Committed', enqueued: 1, joined: 5 },
  { ...left, reply: 'Committed', enqueued: 13, joined: 15 },
  { ...left, reply: 'Committed', enqueued: 14, joined: 16 },
  { ...right, reply: 'Committed', enqueued: 18, joined: 25 },
]

const trace = {
  version: 3,
  unit: 'ms',
  roster: ['left', 'right'],
  periods: [{ phase: 'warm', first: 2, count: 1 }],
  turns: [
    { ...left, turn: 1, marks: { ...marks, returned: 300 } },
    { ...right, marks },
    { ...left, marks },
  ],
  plans: [
    { ...left, ...plan },
    { ...right, ...plan, currentSpan: [12, 13], measurementSpans: [] },
  ],
  batches: [{ queue: 'Append', members }],
}

test('the last turn per thread clips and merges overlapping appends and projections', () => {
  expect(turnCoverage(JSON.stringify(trace), 1)).toMatchObject({
    threads: 2,
    turns: 2,
    ms: {
      turn: { mean: 22 },
      first_request: { p95: 4 },
      append: { mean: 6 },
      outside_append: { mean: 16 },
      second_gap: { p99: 10 },
      gap_plan: { p99: 9 },
      gap_projection: { mean: 2 },
      gap_context: { p50: 1, p95: 4 },
      gap_append: { mean: 2.5 },
      gap_other: { p50: 3, p99: 6 },
    },
  })
})

test('a wide window cannot silently include cold work', () => {
  const single = { ...trace, turns: trace.turns.filter(({ thread }) => thread === 'left') }

  expect(() => turnCoverage(JSON.stringify(single), 2)).toThrow('warm period')
})

test('only committed writes in the chosen turns contribute waits', () => {
  const extras = [
    { ...left, turn: 1, reply: 'Committed', enqueued: 1 },
    { ...left, turn: 1, cancelledAt: 3, enqueued: 2 },
    { thread: 'unmeasured', turn: 2, reply: 'Committed', enqueued: 1 },
    { ...right, enqueued: 4, cancelledAt: 7 },
    { ...left, enqueued: 5, reply: 'Superseded', joined: 20 },
    { ...left, enqueued: 6, reply: 'Rejected', joined: 18 },
    { ...left, enqueued: 9, failedAt: 14 },
  ]

  const mixed = { ...trace, batches: [...trace.batches, { queue: 'Append', members: extras }] }

  expect(turnCoverage(JSON.stringify(mixed), 1).ms).toMatchObject({
    append: { mean: 6 },
    outside_append: { mean: 16 },
    gap_append: { mean: 2.5 },
  })
})

test('an unjoined commit in a selected turn is not silently discarded', () => {
  const extra = { ...right, enqueued: 12, reply: 'Committed' }
  const missing = { ...trace, batches: [{ queue: 'Append', members: [...members, extra] }] }

  expect(() => turnCoverage(JSON.stringify(missing), 1)).toThrow(Error)
})

test('an incomplete turn or an inverted span cannot contribute a zero cost', () => {
  const missing = { ...trace, plans: trace.plans.slice(1) }

  expect(() => turnCoverage(JSON.stringify(missing), 1)).toThrow(Error)

  const reversed = { ...trace, plans: trace.plans.map((row) => ({ ...row, currentSpan: [8, 7] })) }

  expect(() => turnCoverage(JSON.stringify(reversed), 1)).toThrow(Error)
})

test('a thread missing all completed turns cannot disappear from the report', () => {
  const incomplete = { ...trace, turns: trace.turns.filter(({ thread }) => thread === 'left') }

  expect(() => turnCoverage(JSON.stringify(incomplete), 1)).toThrow('thread roster')
})
