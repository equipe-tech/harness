import { expect, test } from 'bun:test'

import { makeTurnProbe } from './turn-probe.ts'

test('concurrent requests keep the measured projection with the thread planning it', () => {
  const probe = makeTurnProbe()

  probe.startTurn('left', 23)

  probe.startTurn('right', 2)

  probe.plan('left', 'run-a', 7)

  const second = probe.plan('left', 'run-a', 10)
  const first = probe.plan('right', 'run-b', 5)

  probe.compaction(second, () => probe.projection('measurementSpans', () => 3))

  probe.compaction(first, () => probe.projection('cutSpans', () => 1))

  const span = [expect.any(Number), expect.any(Number)]

  expect(probe.snapshot().plans).toMatchObject([
    { thread: 'left', turn: 23, request: 1, measurementSpans: [] },
    { thread: 'left', turn: 23, request: 2, measurementSpans: [span], cutSpans: [] },
    { thread: 'right', turn: 2, request: 1, measurementSpans: [], cutSpans: [span] },
  ])
})

test('single-thread warm coverage starts after the first resumed turn', () => {
  const probe = makeTurnProbe()
  const record = { thread: 'one', events: 13, provider: [], inputTokens: [], wallMs: 5 }

  probe.endTurn({ ...record, turn: 301, marks: { submit: 2, returned: 7 } })

  probe.endTurn({ ...record, turn: 302, marks: { submit: 9, returned: 14 } })

  probe.endTurn({ ...record, turn: 303, marks: { submit: 18, returned: 23 } })

  expect(probe.snapshot().periods).toEqual([
    { phase: 'cold', first: 301, count: 1, start: 2, stop: 7 },
    { phase: 'warm', first: 302, count: 2, start: 9, stop: 23 },
  ])
})
