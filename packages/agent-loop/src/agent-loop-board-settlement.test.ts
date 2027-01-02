import { expect, test } from 'bun:test'

import { Effect, Layer, Stream } from 'effect'

import {
  exec,
  responseEnded,
  runWithDelegation,
  scriptedProvider,
  stop,
  submitAndRead,
  toolCall,
} from './agent-loop.fixture.ts'
import { TaskDelegation } from './task-delegation.ts'
import { ThreadCoordination } from './thread-coordination.ts'
import { outcome } from './thread-events.test-utils.ts'

const attempt = { task: 'parser', attempt: 'one' }
const complete = { _tag: 'Complete', ...attempt, result: 'Fixed', evidence: 'Imports pass' }
const release = { _tag: 'Release', ...attempt }

const delegate = () => toolCall('delegate', 'worker', { task: 'Update the parser.' })

const plan = () =>
  toolCall('plan_board', 'plan', {
    revision: 3,
    action: { _tag: 'Create', title: 'Review', expected: 'Report', needs: [] },
  })

const board = (calls: Array<string>) =>
  Layer.merge(
    TaskDelegation.layer(),
    Layer.succeed(ThreadCoordination, {
      allowed: () => Effect.succeed('Board'),
      execute: ({ toolCallId }) => {
        calls.push(toolCallId)

        return Effect.succeed('{"revision":4}')
      },
    }),
  )

test('staged delegation holds completion before the worker wait is committed, not Board planning', async () => {
  const calls: Array<string> = []

  const provider = scriptedProvider([
    () =>
      Stream.make(
        delegate(),
        toolCall('work_board', 'finish', { revision: 3, action: complete }),
        plan(),
        responseEnded('ToolUse'),
      ),
    stop,
  ])

  const events = await runWithDelegation(provider, board(calls), submitAndRead('Fix the parser.'))

  expect(events.filter((event) => event._tag === 'TaskDelegated')).toMatchObject([
    { toolCallId: 'worker' },
  ])

  expect(calls).toEqual(['plan'])
  expect(outcome(events, 'finish')).toMatchObject({ _tag: 'Failed' })
})

test('a release prevents sibling delegation or execution from starting after the task is available', async () => {
  const calls: Array<string> = []

  const provider = scriptedProvider([
    () =>
      Stream.make(
        toolCall('work_board', 'release', { revision: 3, action: release }),
        delegate(),
        exec('late', 'store("write",1)'),
        responseEnded('ToolUse'),
      ),
    stop,
  ])

  const events = await runWithDelegation(provider, board(calls), submitAndRead('Release the task.'))

  expect(calls).toEqual(['release'])

  expect(
    events.filter((event) => event._tag === 'TaskDelegated' || event._tag === 'CellStarted'),
  ).toEqual([])

  expect(outcome(events, 'worker')).toMatchObject({ _tag: 'Failed' })
  expect(outcome(events, 'late')).toMatchObject({ _tag: 'Failed' })
})
