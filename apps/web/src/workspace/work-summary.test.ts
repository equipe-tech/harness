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

const open = { _tag: 'Work', sequence: 1, open: true, startedAt: 1000, finishedAt: null } as const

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

test('ranks calls by frequency and retains failures outside the three most frequent kinds', () => {
  const work = {
    ...open,
    steps: [
      tool({ kind: 'Search' }),
      tool({ kind: 'Read' }),
      tool({ kind: 'Edit' }),
      tool({ kind: 'Command', status: 'Failed' }),
      tool({ kind: 'Read', status: 'Running' }),
    ],
  } as const

  expect(workTitle(work, true)).toBe('5 calls · read ×2 · search · edit · +1 more · 1 failed')
})

test('counts running calls before they finish', () => {
  const running = tool({ kind: 'Command', status: 'Running' })
  const started = { ...open, steps: [running] }
  const advanced = { ...open, steps: [tool({ kind: 'Read' }), running] }

  expect([workTitle(started, true), workTitle(advanced, true), workTitle(advanced, false)]).toEqual(
    ['1 call · command', '2 calls · read · command', '2 calls · read · command · 1 interrupted'],
  )
})

test('counts a task as delegated while it still runs', () => {
  const task = tool({ kind: 'Task', target: 'Audit the API.', status: 'Running' })

  expect([workTitle({ ...open, steps: [task] }, true), toolLabel(task, true)]).toEqual([
    '1 call · delegated task',
    { verb: 'Delegated', target: 'Audit the API.', status: 'Running', note: 'running' },
  ])
})

test('tells a worker question and the message that answers it apart from a delegated task', () => {
  const answer = tool({ kind: 'WorkerMessage', target: 'Use roundHalfUp.', status: 'Running' })

  const work = {
    ...open,
    steps: [
      tool({ kind: 'Task', target: 'Audit src/pdf.' }),
      { _tag: 'WorkerQuestion', sequence: 2, text: 'Which helper is the default?' },
      answer,
    ],
  } as const

  expect([workTitle(work, true), toolLabel(answer, true)]).toEqual([
    '2 calls · delegated task · worker message · got 1 worker question',
    { verb: 'Told a worker', target: 'Use roundHalfUp.', status: 'Running', note: 'running' },
  ])
})

test('labels a running tool call as interrupted when its thread no longer runs', () => {
  const running = tool({ kind: 'Read', target: 'src/invoices.ts', status: 'Running' })

  expect([toolLabel(running, true), toolLabel(running, false)]).toEqual([
    { verb: 'Reading', target: 'src/invoices.ts', status: 'Running', note: undefined },
    { verb: 'Read', target: 'src/invoices.ts', status: 'Interrupted', note: 'interrupted' },
  ])
})

test('names the kind of a tool call that has no target', () => {
  expect(toolLabel(tool({ kind: 'Script' }), true).verb).toBe('Ran a script')
})

test('distinguishes waiting for a script from running one', () => {
  const wait = tool({ kind: 'Script', name: 'wait', status: 'Failed' })
  const steps = [tool({ kind: 'Script', name: 'exec' }), wait, tool({ kind: 'CommandSession' })]

  expect(workTitle({ ...open, steps }, true)).toBe(
    '3 calls · script · wait · command session · 1 failed',
  )

  expect(toolLabel(wait, true)).toEqual({
    verb: 'Waited for a script',
    target: '',
    status: 'Failed',
    note: 'failed',
  })
})

test('keeps distinct tool names when there is no specialized kind', () => {
  const steps = ['lookup', 'inspect', 'lookup'].map((name) => tool({ kind: 'Other', name }))

  expect(workTitle({ ...open, steps }, true)).toBe('3 calls · lookup ×2 · inspect')
})

test('shows the question of a waiting tool call as its target', () => {
  const question = tool({ kind: 'Question', target: 'Which color?', status: 'Waiting' })

  expect(toolLabel(question, true)).toEqual({
    verb: 'Asked',
    target: 'Which color?',
    status: 'Waiting',
    note: 'waiting for you',
  })

  expect(toolLabel(question, true, true).note).toBe('waiting for the coordinator')
})
