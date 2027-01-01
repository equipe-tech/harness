import { expect, test } from 'bun:test'

import { RunId } from '@harness/contracts/ids'
import { Deferred, Effect, Layer, Stream } from 'effect'

import {
  exec,
  handle,
  responseEnded,
  runWithDelegation,
  scriptedProvider,
  signal,
  stop,
  submitAndRead,
  testTool,
  thread,
  toolCall,
} from './agent-loop.fixture.ts'
import { TaskDelegation } from './task-delegation.ts'
import { ThreadCoordination } from './thread-coordination.ts'
import { outcome } from './thread-events.test-utils.ts'
import { ThreadStore } from './thread-store.ts'

const attempt = { task: 'parser', attempt: 'one' }
const complete = { _tag: 'Complete', ...attempt, result: 'Fixed', evidence: 'Imports pass' }
const release = { _tag: 'Release', ...attempt }
const block = { _tag: 'Block', ...attempt, reason: 'Waiting for a fixture' }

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

test('a yielded cell can write after its exec result, so the attempt settles only after collection', async () => {
  const calls: Array<string> = []
  const started = Deferred.makeUnsafe<void>()
  const write = Deferred.makeUnsafe<void>()
  let cellId = ''

  const patch = testTool('finish_patch', {
    lockMode: 'exclusive',
    run: () =>
      Effect.gen(function* () {
        yield* signal(started)

        yield* Deferred.await(write)

        calls.push('patch')

        return 'Written'
      }),
  })

  const provider = scriptedProvider([
    () =>
      Stream.make(
        exec('edit', 'yield_control(); await tools.finish_patch({})'),
        responseEnded('ToolUse'),
      ),
    ({ messages }) => {
      cellId = handle(messages)

      return Stream.fromEffectDrain(Deferred.await(started)).pipe(
        Stream.concat(
          Stream.make(
            plan(),
            toolCall('work_board', 'early', { revision: 4, action: complete }),
            responseEnded('ToolUse'),
          ),
        ),
      )
    },
    () =>
      Stream.fromEffectDrain(signal(write)).pipe(
        Stream.concat(
          Stream.make(toolCall('wait', 'collect', { cell_id: cellId }), responseEnded('ToolUse')),
        ),
      ),
    () =>
      Stream.make(
        toolCall('work_board', 'retry', { revision: 4, action: complete }),
        responseEnded('ToolUse'),
      ),
    stop,
  ])

  const events = await runWithDelegation(provider, board(calls), submitAndRead('Fix the parser.'), [
    patch,
  ])

  expect(calls).toEqual(['plan', 'patch', 'retry'])
  expect(outcome(events, 'early')).toMatchObject({ _tag: 'Failed' })
  expect(outcome(events, 'retry')).toMatchObject({ _tag: 'Completed' })
})

test('an outstanding background command holds a block even when the command has no resume wait', async () => {
  const calls: Array<string> = []

  const provider = scriptedProvider([
    () =>
      Stream.make(
        toolCall('work_board', 'block', { revision: 3, action: block }),
        responseEnded('ToolUse'),
      ),
    stop,
  ])

  const events = await runWithDelegation(
    provider,
    board(calls),
    Effect.gen(function* () {
      const store = yield* ThreadStore

      yield* store.append(thread, {
        _tag: 'CommandSessionOpened',
        runId: RunId.make('earlier'),
        sessionId: 31,
        background: {
          id: 31,
          name: 'Build',
          command: 'build',
          completion: 'silent',
          status: 'running',
          startedAt: 1,
          lastLine: '',
        },
      })

      return yield* submitAndRead('Block the task.')
    }),
  )

  expect(calls).toEqual([])
  expect(outcome(events, 'block')).toMatchObject({ _tag: 'Failed' })
})
