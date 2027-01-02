import { expect, test } from 'bun:test'

import { RunId } from '@harness/contracts/ids'

import { shownTasks } from './task-list.ts'
import type { TaskStep } from './task-list.ts'

const runId = RunId.make('reporting-run')

const list = (...statuses: ReadonlyArray<TaskStep['status']>) => ({
  runId,
  steps: statuses.map((status, index) => ({ text: `Step ${index + 1}`, status })),
})

const working = list('Completed', 'InProgress', 'Pending')

const statuses = (open: RunId | undefined) =>
  shownTasks({ taskList: working, ...(open && { runId: open }) })?.steps.map(({ status }) => status)

test('a step stays in progress only while the run that reported the list is open', () => {
  expect(statuses(runId)).toEqual(['Completed', 'InProgress', 'Pending'])
  expect(statuses(undefined)).toEqual(['Completed', 'Pending', 'Pending'])
  expect(statuses(RunId.make('unrelated-run'))).toEqual(['Completed', 'Pending', 'Pending'])
})

const current = (taskList: typeof working) => shownTasks({ runId, taskList })?.current?.text

test('the current step is the first in progress, then the first pending', () => {
  expect(current(list('Pending', 'InProgress', 'InProgress'))).toBe('Step 2')
  expect(current(list('Completed', 'Pending', 'Pending'))).toBe('Step 2')
  expect(current(list('Completed', 'Completed'))).toBeUndefined()
})

test('an empty list and a thread without one show nothing', () => {
  expect(shownTasks({ runId, taskList: list() })).toBeUndefined()
  expect(shownTasks({ runId })).toBeUndefined()
})
