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

const lookup = (attempt: string, run: string, completed = true): ReadonlyArray<ThreadEventData> => {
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
        arguments: attempt === 'a' ? 'Dália' : { topic: 'dália' },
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

const compile = (changes: ReadonlyArray<ThreadEventData>, budget = 1000) => {
  const events = sequenced([
    ...request('first', 'Plan the shipment.'),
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
