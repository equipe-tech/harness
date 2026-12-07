import { expect, test } from 'bun:test'

import type { WorkStep } from '@harness/contracts/workspace-rpc'

import { toolLabel, workTitle } from './work-summary.ts'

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

test('counts failed, cancelled, and interrupted tool calls apart from the work that was done', () => {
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

  expect([workTitle(work, true), workTitle(work, false)]).toEqual([
    'Worked for 1h 2m · thought · made 2 edits · made 1 other tool call · 1 failed · 1 cancelled · 1 interrupted',
    'Worked for 1h 2m · thought · made 2 edits · made 1 other tool call · 1 failed · 1 cancelled · 2 interrupted',
  ])
})

test('titles an open work block by the work finished so far', () => {
  const running = tool({ kind: 'Command', status: 'Running' })
  const open = { _tag: 'Work', sequence: 1, open: true, startedAt: 1000, finishedAt: null } as const
  const started = { ...open, steps: [running] }
  const advanced = { ...open, steps: [tool({ kind: 'Read' }), running] }

  expect([workTitle(started, true), workTitle(advanced, true), workTitle(advanced, false)]).toEqual(
    ['Working', 'Read 1 file', 'Worked · read 1 file · 1 interrupted'],
  )
})

test('counts a task as delegated while it still runs', () => {
  const task = tool({ kind: 'Task', target: 'Audit the API.', status: 'Running' })
  const work = { _tag: 'Work', sequence: 1, open: true, startedAt: 1000, finishedAt: null } as const

  expect([workTitle({ ...work, steps: [task] }, true), toolLabel(task, true)]).toEqual([
    'Delegated 1 task',
    { verb: 'Delegated', target: 'Audit the API.', status: 'Running', note: 'running' },
  ])
})

test('tells a worker question and the message that answers it apart from a delegated task', () => {
  const answer = tool({ kind: 'WorkerMessage', target: 'Use roundHalfUp.', status: 'Running' })

  const work = {
    _tag: 'Work',
    sequence: 1,
    open: true,
    startedAt: 1000,
    finishedAt: null,
    steps: [
      tool({ kind: 'Task', target: 'Audit src/pdf.' }),
      { _tag: 'WorkerQuestion', sequence: 2, text: 'Which helper is the default?' },
      answer,
    ],
  } as const

  expect([workTitle(work, true), toolLabel(answer, true)]).toEqual([
    'Delegated 1 task · got 1 worker question · sent 1 worker message',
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
