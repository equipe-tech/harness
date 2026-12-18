import { expect, test } from 'bun:test'

import { CellId, RunId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'

import { cellInventory } from '../../../packages/agent-loop/src/cell-collection.ts'
import { makeDifferenceLog } from './model-context-diff.ts'
import { operationChecks } from './model-context-operation-checks.ts'

test('reports the comparison site without including values or user-controlled object keys', () => {
  const log = makeDifferenceLog<{ readonly sequence: number }>(2)

  log.compare({ sequence: 9 }, 'messages', {
    reference: { 'private-file': 'first text' },
    candidate: { 'private-file': 'second text' },
  })

  expect(log.summary()).toEqual({
    compared: 1,
    differences: 1,
    first: [{ sequence: 9, field: 'messages' }],
  })
})

test('shows mismatch excerpts only when requested for private inspection', () => {
  const log = makeDifferenceLog<{ readonly sequence: number }>(1, 'show')

  log.compare({ sequence: 3 }, 'messages', { reference: ['first'], candidate: ['last'] })

  expect(log.summary().first).toEqual([
    {
      sequence: 3,
      field: 'messages',
      path: '$[0]',
      at: 0,
      reference: '"first" (5 characters)',
      candidate: '"last" (4 characters)',
    },
  ])
})

const inventory = (events: ReadonlyArray<ThreadEvent>) => {
  const check = operationChecks.find(({ name }) => name === 'cellInventory')

  return check?.run(
    { cellInventory },
    {
      events,
      facts: {
        active: undefined,
        last: undefined,
        runs: [],
        queued: [],
        submitted: [],
        live: [],
        delivered: [],
      },
    },
  )?.value
}

test('compares the owner and state of an uncollected cell across versions and detects its loss', () => {
  const cellId = CellId.make('cell')
  const runId = RunId.make('run')

  const current = inventory([
    {
      _tag: 'CellStarted',
      runId,
      cellId,
      toolCallId: ToolCallId.make('call'),
      sequence: 1,
      recordedAt: null,
    },
    { _tag: 'CellEnded', runId, cellId, status: 'Completed', sequence: 2, recordedAt: null },
  ])

  const previous = {
    running: [],
    uncollected: [['cell', { owner: '["run","call",null]', runId: 'run', ended: 'Completed' }]],
  }

  const log = makeDifferenceLog<{ readonly sequence: number }>(2)

  log.compare({ sequence: 2 }, 'stored.cellInventory', { reference: previous, candidate: current })

  log.compare({ sequence: 3 }, 'stored.cellInventory', {
    reference: previous,
    candidate: inventory([]),
  })

  expect(log.summary().differences).toBe(1)
  expect(log.summary().first.map(({ sequence }) => sequence)).toEqual([3])
})
