import { expect, test } from 'bun:test'

import type { WorkStep } from '@harness/contracts/workspace-rpc'

import { toolLabel, workDuration, workTitle } from './work-summary.ts'

type Tool = Extract<WorkStep, { _tag: 'Tool' }>

const tool = (step: Partial<Tool> & Pick<Tool, 'kind'>): Tool => ({
  _tag: 'Tool',
  sequence: 1,
  name: 'tool',
  target: '',
  status: 'Completed',
  startedAt: null,
  finishedAt: null,
  ...step,
})

test('includes stopped calls in the totals and counts their outcomes separately', () => {
  const work = {
    _tag: 'Work',
    sequence: 1,
    open: false,
    startedAt: 1000,
    finishedAt: 3_726_000,
    steps: [
      { _tag: 'Thought', sequence: 1, text: 'Plan.' },
      tool({ kind: 'Edit', changes: { added: 4, removed: 1 } }),
      tool({ kind: 'Edit' }),
      tool({ kind: 'Edit', status: 'Interrupted' }),
      tool({ kind: 'Command', status: 'Failed' }),
      tool({ kind: 'Command', status: 'Cancelled' }),
      tool({ kind: 'Read', status: 'Running' }),
      tool({ kind: 'CommandSession' }),
    ],
  } as const

  expect([workTitle(work, true), workTitle(work, false), workDuration(work)]).toEqual([
    '7 calls · edit ×3 · command ×2 · read · +1 more · 1 thought · 1 failed · 1 cancelled · 1 interrupted',
    '7 calls · edit ×3 · command ×2 · read · +1 more · 1 thought · 1 failed · 1 cancelled · 2 interrupted',
    '1h 2m',
  ])
})

test('calls a finished stop_worker call a requested stop, not a stopped worker', () => {
  expect(toolLabel(tool({ kind: 'WorkerStop' }), false).verb).toBe('Requested a worker stop')
})
