import { expect, test } from 'bun:test'

import { InputId, RunId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import type { ToolOutcome } from '@harness/contracts/turn-item'
import { Effect, Layer, Option, Stream } from 'effect'

import {
  assistantText,
  loopLayer,
  responseEnded,
  runWithLoop,
  scriptedProvider,
  stop,
  testTool,
  thread,
  toolCall,
} from './agent-loop.fixture.ts'
import { AgentLoop } from './agent-loop.ts'
import { cancelSavedRun } from './run-cancellation.ts'
import { projectTaskResult, TaskDelegation, taskInputId } from './task-delegation.ts'
import { projectPendingTasks, projectThreadStatus } from './thread-status.ts'
import { ThreadStore } from './thread-store.ts'

const delegateThree = () =>
  Stream.make(
    toolCall('delegate', 'task-files', { task: ' Count the files. ' }),
    toolCall('delegate', 'task-tests', { task: 'Count the tests.' }),
    toolCall('delegate', 'task-lines', { task: 'Count the lines.' }),
    toolCall('sample'),
    responseEnded('ToolUse'),
  )

const answer =
  (...texts: ReadonlyArray<string>) =>
  () =>
    Stream.make(...texts.map(assistantText), responseEnded())

const sample = testTool('sample', { lockMode: 'none', run: () => Effect.succeed('sampled') })

const withDelegation = <A, E>(
  provider: ReturnType<typeof scriptedProvider>,
  program: Effect.Effect<A, E, AgentLoop | ThreadStore>,
) =>
  program.pipe(
    Effect.provide(
      loopLayer(provider.layer, [sample]).pipe(Layer.provide(TaskDelegation.layer(2))),
    ),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

test('parks the run for delegated tasks and continues it with each worker result', async () => {
  const provider = scriptedProvider([
    delegateThree,
    answer('Looking.', 'Seven files.'),
    answer('Nine tests.'),
    stop,
  ])

  await withDelegation(
    provider,
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      yield* loop.submit(thread, 'Measure the project.', 'Interrupt')

      yield* loop.run(thread)

      const parked = yield* store.read(thread)
      const [files, tests] = projectPendingTasks(parked)

      expect(provider.requests).toHaveLength(1)

      expect(provider.requestAt(0).tools.map(({ name }) => name)).toEqual([
        'sample',
        'ask',
        'delegate',
      ])

      expect(projectPendingTasks(parked)).toMatchObject([
        { toolCallId: 'task-files', task: 'Count the files.' },
        { toolCallId: 'task-tests', task: 'Count the tests.' },
      ])

      expect(parked).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            _tag: 'ToolCallFinished',
            toolCallId: 'task-lines',
            outcome: {
              _tag: 'Failed',
              message:
                'One response can delegate at most 2 tasks. Delegate the rest after these finish.',
            },
          }),
        ]),
      )

      expect(projectThreadStatus(parked, 0, false)).toMatchObject({ status: 'Running' })

      if (files === undefined || tests === undefined) {
        return
      }

      yield* loop.submit(files.worker, files.task, 'Interrupt', taskInputId(files.toolCallId))

      yield* loop.run(files.worker)

      yield* loop.run(thread)

      expect(provider.requests).toHaveLength(2)

      expect(projectPendingTasks(yield* store.read(thread))).toMatchObject([
        { toolCallId: 'task-tests' },
      ])

      yield* loop.submit(tests.worker, tests.task, 'Interrupt', taskInputId(tests.toolCallId))

      yield* loop.run(tests.worker)

      yield* loop.run(thread)

      const continued = provider.requestAt(3)

      expect(continued.runId).toBe(provider.requestAt(0).runId)

      expect(continued.messages).toMatchObject([
        { _tag: 'UserMessage', text: 'Measure the project.' },
        { _tag: 'ModelResponse' },
        {
          _tag: 'ToolResult',
          toolCallId: 'task-files',
          outcome: { _tag: 'Completed', content: 'Looking.\n\nSeven files.' },
        },
        {
          _tag: 'ToolResult',
          toolCallId: 'task-tests',
          outcome: { _tag: 'Completed', content: 'Nine tests.' },
        },
        { _tag: 'ToolResult', toolCallId: 'task-lines', outcome: { _tag: 'Failed' } },
        {
          _tag: 'ToolResult',
          toolCallId: 'sample',
          outcome: { _tag: 'Completed', content: 'sampled' },
        },
      ])

      const finished = yield* store.read(thread)

      expect(finished.filter(({ _tag }) => _tag === 'TaskFinished')).toHaveLength(2)
      expect(finished.at(-1)).toMatchObject({ _tag: 'RunEnded', runId: continued.runId })
    }),
  )
})

test('gives every pending task a cancelled result when the parked run is cancelled', async () => {
  const provider = scriptedProvider([delegateThree])

  await withDelegation(
    provider,
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      yield* loop.submit(thread, 'Measure the project.', 'Interrupt')

      yield* loop.run(thread)

      const parked = yield* store.read(thread)
      const { runId } = provider.requestAt(0)

      yield* cancelSavedRun(thread, runId)

      const cancelled = yield* store.read(thread)

      expect(projectPendingTasks(cancelled)).toEqual([])

      expect(cancelled.slice(parked.length)).toMatchObject([
        { _tag: 'TaskFinished', toolCallId: 'task-files' },
        { _tag: 'ToolCallFinished', toolCallId: 'task-files', outcome: { _tag: 'Cancelled' } },
        { _tag: 'TaskFinished', toolCallId: 'task-tests' },
        { _tag: 'ToolCallFinished', toolCallId: 'task-tests', outcome: { _tag: 'Cancelled' } },
        { _tag: 'RunCancelled', runId },
      ])
    }),
  )
})

test('does not offer or park delegate when composition leaves delegation out', async () => {
  const provider = scriptedProvider([delegateThree, stop])

  await runWithLoop(
    provider.layer,
    [sample],
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      yield* loop.submit(thread, 'Measure the project.', 'Interrupt')

      yield* loop.run(thread)

      const events = yield* store.read(thread)

      expect(provider.requestAt(0).tools.map(({ name }) => name)).toEqual(['sample', 'ask'])
      expect(provider.requests).toHaveLength(2)
      expect(events.some(({ _tag }) => _tag === 'TaskDelegated')).toBe(false)
      expect(events.at(-1)).toMatchObject({ _tag: 'RunEnded' })
    }),
  )
})

const runId = RunId.make('worker-run')
const inputId = InputId.make('task:call')
const failure = { reason: 'ProviderFailed', message: 'The provider failed.' } as const

const history = (...data: ReadonlyArray<ThreadEventData>) =>
  [{ _tag: 'InputAccepted', runId, inputId } as const, ...data].map(
    (event, index): ThreadEvent => ({ ...event, sequence: index + 1, recordedAt: null }),
  )

type ResultCase = readonly [
  name: string,
  events: ReadonlyArray<ThreadEvent>,
  expected: Option.Option<ToolOutcome>,
]

const resultCases: ReadonlyArray<ResultCase> = [
  ['an open run', history(), Option.none()],
  [
    'a cancelled run',
    history({ _tag: 'RunCancelled', runId }),
    Option.some({ _tag: 'Failed', message: 'The worker run was cancelled before it finished.' }),
  ],
  [
    'a paused run',
    history({ _tag: 'RunPaused', runId, ...failure }),
    Option.some({ _tag: 'Failed', message: 'The worker stopped: The provider failed.' }),
  ],
  [
    'a failed run',
    history({ _tag: 'RunEnded', runId, failure }),
    Option.some({ _tag: 'Failed', message: 'The worker failed: The provider failed.' }),
  ],
  [
    'a run that ended without text',
    history({ _tag: 'RunEnded', runId }),
    Option.some({ _tag: 'Completed', content: 'The worker finished without a final message.' }),
  ],
  [
    'a paused run that later ended',
    history({ _tag: 'RunPaused', runId, ...failure }, { _tag: 'RunEnded', runId }),
    Option.some({ _tag: 'Completed', content: 'The worker finished without a final message.' }),
  ],
]

test.each(resultCases)('reads the task result of %s', (_name, events, expected) => {
  expect(projectTaskResult(events, inputId)).toEqual(expected)
})
