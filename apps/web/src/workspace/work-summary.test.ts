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

test('counts each kind of step and the failed tool calls of a closed work block', () => {
  const title = workTitle({
    _tag: 'Work',
    sequence: 1,
    open: false,
    startedAt: 1000,
    finishedAt: 3_726_000,
    steps: [
      { _tag: 'Thought', sequence: 1, text: 'Plan.' },
      tool({ kind: 'Edit' }),
      tool({ kind: 'Edit' }),
      tool({ kind: 'Command', status: 'Failed' }),
      tool({ kind: 'CommandSession' }),
    ],
  })

  expect(title).toBe(
    'Worked for 1h 2m · thought · ran 1 command · made 2 edits · made 1 other tool call · 1 failed',
  )
})

test('labels a running tool call as interrupted when its work block is no longer live', () => {
  const running = tool({ kind: 'Command', status: 'Running' })

  expect([toolLabel(running, true), toolLabel(running, false)]).toEqual([
    { verb: 'Running a command', target: '', status: 'Running', note: undefined },
    { verb: 'Ran a command', target: '', status: 'Interrupted', note: 'interrupted' },
  ])
})

test('shows the question of a waiting tool call as its target', () => {
  const question = tool({ kind: 'Question', target: 'Which color?', status: 'Waiting' })

  expect(toolLabel(question, true)).toEqual({
    verb: 'Asked',
    target: 'Which color?',
    status: 'Waiting',
    note: 'waiting for you',
  })
})
