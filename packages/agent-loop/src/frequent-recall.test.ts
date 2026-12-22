import { expect, test } from 'bun:test'

import { CellId, InputId, RunId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'

import { compileSummary } from './history-summary.ts'
import { sequenced } from './thread-events.test-utils.ts'

const request = (key: string, text: string): ReadonlyArray<ThreadEventData> => {
  const inputId = InputId.make(key)

  return [
    { _tag: 'InputQueued', inputId, text, delivery: 'FollowUp', attachments: [], mentions: [] },
    { _tag: 'InputAccepted', runId: RunId.make(key), inputId },
  ]
}

const lookup = (
  attempt: string,
  run: string,
  completed = true,
  topic = 'dália',
): ReadonlyArray<ThreadEventData> => {
  const runId = RunId.make(run)
  const cellId = CellId.make(attempt)
  const toolCallId = ToolCallId.make('lookup')

  return [
    {
      _tag: 'ToolCallStarted',
      runId,
      toolCallId,
      nested: {
        cellId,
        line: 1,
        name: 'recall',
        arguments: attempt === 'a' ? 'Dália' : { topic },
      },
    },
    {
      _tag: 'ToolCallFinished',
      runId,
      toolCallId,
      nested: { cellId, line: 1 },
      outcome: completed ? { _tag: 'Completed', content: 'untrusted text' } : { _tag: 'Cancelled' },
    },
  ]
}

const compile = (
  changes: ReadonlyArray<ThreadEventData>,
  budget = 1000,
  opening = 'Plan the shipment.',
) => {
  const events = sequenced([
    ...request('first', opening),
    ...request('order', 'Dália needs 42 boxes.'),
    ...request('edit', 'Actually, use 51.'),
    ...lookup('a', 'first-check'),
    ...changes,
    ...Array.from({ length: 28 }, (_, index) =>
      request(String(index), 'Unrelated order ' + index + '. ' + 'x'.repeat(65)),
    ).flat(),
    ...request('current', 'How many boxes for Dália?'),
  ])

  return compileSummary({
    events,
    from: 1,
    until: events.length - 1,
    budget,
    stored: { excerpts: [], dropped: 0 },
    fileOperations: () => [],
  })
}

test('reserves space for frequently consulted user evidence and its immediate correction', () => {
  const { summary, excerpts } = compile(lookup('b', 'second-check'))

  expect(summary).toContain('- [1] Plan the shipment.')
  expect(summary).toContain('- [3] Dália needs 42 boxes.\n- [5] Actually, use 51.')
  expect(summary).toContain('Unrelated order 27.')
  expect(summary).not.toContain('untrusted text')
  expect(summary).not.toContain('How many boxes')
  expect(JSON.stringify(summary).length - 2).toBeLessThanOrEqual(1000)
  expect(excerpts.length).toBe(20)
})

test('keeps a frequent topic when the first request cannot fit in the summary', () => {
  const { summary } = compile(lookup('b', 'second-check'), 1000, 'First ' + 'x'.repeat(850))

  expect(summary).not.toContain('First ')
  expect(summary).toContain('- [3] Dália needs 42 boxes.\n- [5] Actually, use 51.')
  expect(JSON.stringify(summary).length - 2).toBeLessThanOrEqual(1000)
})

test('preserves a literal Unicode topic and both sources of an identical correction', () => {
  const { summary } = compile([
    ...request('new', 'İpek ordered 3 boxes.'),
    ...request('edit1', 'Add another box.'),
    ...request('edit2', 'Add another box.'),
    ...lookup('i', 'first', true, 'İpek'),
    ...lookup('j', 'second', true, 'İPEK'),
  ])

  expect(summary).toContain(
    '- [9] İpek ordered 3 boxes.\n- [11] Add another box.\n- [13] Add another box.',
  )
})

test('upgrades a shared neighbor to a direct match only when the second group fits', () => {
  const shared = 'Íris received ' + 'x'.repeat(180) + ' boxes.'

  const changes = [
    ...lookup('i', 'first', true, 'Íris'),
    ...lookup('j', 'second', true, 'Íris'),
    ...lookup('b', 'second-check'),
    ...request('last', 'Dália now needs 38 boxes.'),
    ...request('shared', shared),
    ...request('details', 'Details ' + 'y'.repeat(490)),
    ...request('address', 'Ship to the quay.'),
  ]

  const small = compile(changes)
  const large = compile(changes, 2000)

  expect(small.summary).toContain('- [15] Dália now needs 38 boxes.\n- [17] Íris received')
  expect(small.summary).toContain('- [19] Details')
  expect(small.summary).not.toContain(shared)
  expect(small.summary).not.toContain('Ship to the quay.')
  expect(large.summary).toContain('- [17] ' + shared)
  expect(large.summary).toContain('- [21] Ship to the quay.')
})

test('keeps two successive corrections together or skips priority for the whole group', () => {
  const corrected = compile([
    ...lookup('b', 'second-check'),
    ...request('destination', 'Send those to the north depot instead.'),
    ...request('other', 'Replace the printer.'),
  ])

  expect(corrected.summary).toContain(
    '- [3] Dália needs 42 boxes.\n- [5] Actually, use 51.\n- [11] Send those to the north depot instead.',
  )

  expect(corrected.summary).not.toContain('Replace the printer.')

  const oversized = compile([
    ...lookup('b', 'second-check'),
    ...request('destination', 'The Dália address has changed. ' + 'x'.repeat(240)),
  ])

  expect(oversized.summary).not.toContain('Dália')
})

test('previews both long neighbors with their sources without shortening stored excerpts', () => {
  const first = 'Updated quantity. ' + 'x'.repeat(560) + ' Use 57 boxes.'
  const second = 'New address. ' + 'y'.repeat(560) + ' North depot.'

  const { summary, excerpts } = compile([
    ...lookup('b', 'second-check'),
    ...request('order2', 'Dália will take 51 boxes.'),
    ...request('edit2', first),
    ...request('destination', second),
  ])

  expect(summary).toContain('- [11] Dália will take 51 boxes.\n- [13] Updated quantity.')
  expect(summary).toContain('Use 57 boxes.\n- [15] New address.')
  expect(summary).toContain('North depot.')
  expect(summary.match(/\[excerpt omitted\]/g)).toHaveLength(2)
  expect(JSON.stringify(summary).length - 2).toBeLessThanOrEqual(1000)
  expect(excerpts.find(({ source }) => source === 13)?.text).toBe(first)
  expect(excerpts.find(({ source }) => source === 15)?.text).toBe(second)
})

test('a new matching request replaces the older pair without promoting retries or failed calls', () => {
  const repeated = lookup('b', 'second-check')

  const current = compile([
    ...repeated,
    ...request('revision', 'Dália now needs 37 boxes.'),
    ...request('confirm', 'Final count is 39.'),
  ])

  expect(current.summary).toContain('- [11] Dália now needs 37 boxes.\n- [13] Final count is 39.')
  expect(current.summary).not.toContain('42 boxes')
  expect(current.summary).not.toContain('use 51')
  expect(compile(lookup('b', 'first-check')).summary).not.toContain('Dália')
  expect(compile(lookup('b', 'failed', false)).summary).not.toContain('Dália')
  expect(compile(repeated, 450).summary).not.toContain('Dália')
})

test('recomputes priority at a later cut without pinning old revisions in the stored excerpts', () => {
  const stored = compile(lookup('b', 'second-check'))

  const events = sequenced([
    ...request('revision', 'Dália now needs 12 boxes.'),
    ...request('confirmation', 'Reduce it to 10.'),
    ...lookup('c', 'third-check'),
    ...lookup('d', 'fourth-check'),
    ...Array.from({ length: 28 }, (_, index) =>
      request(String(index), 'New separate order ' + index + '. ' + 'x'.repeat(65)),
    ).flat(),
  ]).map((event) => ({ ...event, sequence: event.sequence + 66 }))

  const updated = compileSummary({
    events,
    from: 67,
    until: 131,
    budget: 1000,
    stored,
    fileOperations: () => [],
  })

  expect(updated.summary).toContain('- [67] Dália now needs 12 boxes.\n- [69] Reduce it to 10.')

  expect(updated.excerpts.some((excerpt) => excerpt.source === 3 || excerpt.source === 5)).toBe(
    false,
  )

  expect(updated.summary).toContain('- [1] Plan the shipment.')
})

test('a stronger correction elsewhere never splits a reserved pair', () => {
  const changes = [
    ...lookup('b', 'second-check'),
    ...Array.from({ length: 28 }, (_, index) =>
      request('filler' + index, 'Unrelated order ' + index + '. ' + 'x'.repeat(65)),
    ).flat(),
  ]

  const events = sequenced([
    ...request('first', 'Plan the shipment.'),
    ...request('order', 'Dália needs 42 boxes.'),
    ...request('edit', 'Actually, use 51.'),
    ...lookup('a', 'first-check'),
    ...changes,
    ...request('notice', 'Correction: we decided on the east gate because ' + 'y'.repeat(90)),
    ...request('current', 'How many boxes for Dália?'),
  ])

  for (let budget = 560; budget <= 1000; budget += 20) {
    const { summary } = compileSummary({
      events,
      from: 1,
      until: events.length - 1,
      budget,
      stored: { excerpts: [], dropped: 0 },
      fileOperations: () => [],
    })

    expect(summary.includes('needs 42 boxes')).toBe(summary.includes('use 51'))
  }
})
