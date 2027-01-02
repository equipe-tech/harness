import { expect, test } from 'bun:test'

import { RunId } from '@harness/contracts/ids'
import type { PlanUpdate } from '@harness/contracts/plan-update'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { Schema } from 'effect'

import { record } from './preview-recorder.ts'
import { makeTaskListProjection, projectTaskList } from './task-list.ts'

const second = 1000

const plan = (
  ...steps: ReadonlyArray<readonly [string, PlanUpdate['plan'][number]['status']]>
) => ({
  plan: steps.map(([step, status]) => ({ step, status })),
})

const first = plan(['Read', 'in_progress'], ['Fix', 'pending'], ['Test', 'pending'])

const started = () => record('tasks', 0).input('Fix the total.').cell()

const call = (recorder: ReturnType<typeof record>, args: Schema.Json) =>
  recorder.nested('update_plan', args)

const steps = (events: ReadonlyArray<ThreadEvent>) => projectTaskList(events).taskList?.steps

test('a list replaces the previous one only when its call succeeds', () => {
  const history = call(started(), first)

  history.nested('update_plan', plan(['Rejected', 'pending']), {
    _tag: 'Failed',
    message: 'Invalid arguments',
  })

  call(history, { plan: [{ step: 'Unknown status', status: 'running' }] })

  expect(projectTaskList(history.events)).toEqual({
    taskList: {
      runId: RunId.make('tasks-run'),
      steps: [
        { text: 'Read', status: 'InProgress' },
        { text: 'Fix', status: 'Pending' },
        { text: 'Test', status: 'Pending' },
      ],
    },
  })

  expect(projectTaskList(history.events.slice(0, 5))).toEqual({})
})

test('an empty plan clears the list and blank steps are left out', () => {
  const history = call(started(), plan(['  Read  ', 'pending'], ['   ', 'pending']))

  expect(steps(history.events)).toEqual([{ text: 'Read', status: 'Pending' }])
  expect(steps(call(history, { plan: [] }).events)).toEqual([])
})

test('a long step is cut and a long list is kept whole', () => {
  const long = plan(
    ...Array.from(
      { length: 100 },
      (_, index) => [`${index} ${'x'.repeat(900)}`, 'pending'] as const,
    ),
  )

  const saved = steps(call(started(), long).events)

  expect(saved).toHaveLength(100)
  expect(saved?.[99]?.text).toHaveLength(200)
  expect(saved?.[99]?.text).toEndWith('…')
})

test('a list survives compaction and a later run that does not touch it', () => {
  const history = call(started(), first).compact().end()
  const ended = projectTaskList(history.events)

  history.input('Explain the change.').say('It rounds once.').end()

  expect(ended.taskList?.runId).toBe(RunId.make('tasks-run'))
  expect(projectTaskList(history.events)).toEqual(ended)
})

test('a completed step keeps the time since it started', () => {
  const history = call(started(), first).after(9)

  call(history, plan(['Read', 'completed'], ['Fix', 'in_progress'], ['Test', 'pending'])).after(4)

  call(history, plan(['Read', 'completed'], ['Fix', 'completed'], ['Test', 'in_progress']))

  expect(steps(history.events)).toEqual([
    { text: 'Read', status: 'Completed', durationMs: 10 * second },
    { text: 'Fix', status: 'Completed', durationMs: 5 * second },
    { text: 'Test', status: 'InProgress' },
  ])
})

test('steps that complete together do not share one duration', () => {
  const history = call(started(), plan(['Read', 'pending'], ['Fix', 'pending'])).after(5)

  call(history, plan(['Read', 'completed'], ['Fix', 'completed']))

  expect(steps(history.events)).toEqual([
    { text: 'Read', status: 'Completed', durationMs: 6 * second },
    { text: 'Fix', status: 'Completed' },
  ])
})

test('changed text and a later run do not inherit the start of another step', () => {
  const history = call(started(), plan(['Read', 'in_progress'], ['Fix', 'in_progress'])).after(5)

  call(history, plan(['Read the API', 'completed'], ['Fix', 'in_progress'])).end()

  history.after(3600).input('Go on.').cell()

  call(history, plan(['Read the API', 'completed'], ['Fix', 'completed']))

  expect(steps(history.events)).toEqual([
    { text: 'Read the API', status: 'Completed' },
    { text: 'Fix', status: 'Completed' },
  ])
})

test('each appended event projects the same list as a full read', () => {
  const project = makeTaskListProjection()
  const history = call(started(), first).after(3)

  call(history, plan(['Read', 'completed'], ['Fix', 'in_progress'], ['Test', 'pending'])).end()

  for (let end = 0; end <= history.events.length; end += 1) {
    const events = history.events.slice(0, end)

    expect(project(events)).toEqual(projectTaskList(events))
  }
})
