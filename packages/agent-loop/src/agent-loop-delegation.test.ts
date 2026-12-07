import { expect, test } from 'bun:test'

import { InputId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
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
import { pendingInput } from './thread-projections.ts'
import { projectPendingTasks, projectThreadStatus } from './thread-status.ts'
import { ThreadStore } from './thread-store.ts'

const delegateThree = () =>
  Stream.make(
    toolCall('delegate', 'task-files', { task: ' Count the files. ' }),
    toolCall('delegate', 'task-tests', { task: 'Count the tests.' }),
    toolCall('delegate', 'task-lines', { task: 'Count the lines.' }),
    toolCall('exec', 'sample', { code: 'await tools.sample({})' }),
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
        'exec',
        'wait',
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
          outcome: { _tag: 'Completed', content: 'Script completed.\nsampled' },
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

      expect(provider.requestAt(0).tools.map(({ name }) => name)).toEqual(['exec', 'wait', 'ask'])
      expect(provider.requests).toHaveLength(2)
      expect(events.some(({ _tag }) => _tag === 'TaskDelegated')).toBe(false)
      expect(events.at(-1)).toMatchObject({ _tag: 'RunEnded' })
    }),
  )
})

test('answers a question and waits for the task when one response asks and delegates', async () => {
  const provider = scriptedProvider([
    () =>
      Stream.make(
        toolCall('delegate', 'task-files', { task: 'Count the files.' }),
        toolCall('ask', 'question', { question: 'Which folder?' }),
        responseEnded('ToolUse'),
      ),
    answer('Seven files.'),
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
      const [files] = projectPendingTasks(parked)

      expect(projectThreadStatus(parked, 0, false)).toMatchObject({
        status: 'Waiting',
        pendingQuestion: { toolCallId: 'question' },
      })

      yield* loop.submit(thread, 'The source folder.', 'Interrupt')

      yield* loop.run(thread)

      const answered = yield* store.read(thread)

      expect(answered.slice(parked.length)).toMatchObject([
        { _tag: 'QuestionAnswered', toolCallId: 'question', text: 'The source folder.' },
        { _tag: 'ToolCallFinished', toolCallId: 'question' },
      ])

      expect(provider.requests).toHaveLength(1)
      expect(projectPendingTasks(answered)).toMatchObject([{ toolCallId: 'task-files' }])

      if (files === undefined) {
        return
      }

      yield* loop.submit(files.worker, files.task, 'Interrupt', taskInputId(files.toolCallId))

      yield* loop.run(files.worker)

      yield* loop.run(thread)

      expect(provider.requestAt(2).messages.slice(2)).toMatchObject([
        {
          _tag: 'ToolResult',
          toolCallId: 'task-files',
          outcome: { _tag: 'Completed', content: 'Seven files.' },
        },
        {
          _tag: 'ToolResult',
          toolCallId: 'question',
          outcome: { _tag: 'Completed', content: 'The source folder.' },
        },
      ])
    }),
  )
})

test('never starts a run for a task input that was cancelled before a run accepted it', async () => {
  const provider = scriptedProvider([stop])

  await withDelegation(
    provider,
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore
      const task = taskInputId(ToolCallId.make('call'))

      yield* loop.submit(thread, 'Count the files.', 'Interrupt', task)

      yield* loop.cancelInput(thread, task)

      yield* loop.run(thread)

      const events = yield* store.read(thread)

      expect(provider.requests).toHaveLength(0)

      expect(events).toMatchObject([
        { _tag: 'InputQueued', inputId: task },
        { _tag: 'InputAccepted', inputId: task },
        { _tag: 'RunCancelled' },
      ])

      expect(projectTaskResult(events, task)).toEqual(
        Option.some({
          _tag: 'Failed',
          message: 'The worker run was cancelled before it finished.',
        }),
      )
    }),
  )
})

test('cancels the run that accepted a task input and no later run of the worker', async () => {
  const provider = scriptedProvider([
    answer('Seven files.'),
    () =>
      Stream.make(
        toolCall('ask', 'question', { question: 'Which folder?' }),
        responseEnded('ToolUse'),
      ),
    () =>
      Stream.make(
        toolCall('ask', 'question', { question: 'Which folder?' }),
        responseEnded('ToolUse'),
      ),
  ])

  await withDelegation(
    provider,
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore
      const finished = taskInputId(ToolCallId.make('finished'))
      const open = taskInputId(ToolCallId.make('open'))
      const other = ThreadId.make('other-worker')

      yield* loop.submit(thread, 'Count the files.', 'Interrupt', finished)

      yield* loop.run(thread)

      yield* loop.submit(thread, 'Count them again.', 'Interrupt')

      yield* loop.run(thread)

      const later = yield* store.read(thread)

      yield* loop.cancelInput(thread, finished)

      expect(yield* store.read(thread)).toEqual(later)
      expect(projectThreadStatus(later, 0, false)).toMatchObject({ status: 'Waiting' })

      yield* loop.submit(other, 'Count the tests.', 'Interrupt', open)

      yield* loop.run(other)

      yield* loop.cancelInput(other, open)

      expect((yield* store.read(other)).at(-1)).toMatchObject({
        _tag: 'RunCancelled',
        runId: provider.requestAt(2).runId,
      })
    }),
  )
})

test('cancels the run that an answer resumed when the input of the answer is cancelled', async () => {
  const provider = scriptedProvider([
    () =>
      Stream.make(
        toolCall('ask', 'question', { question: 'Which folder?' }),
        responseEnded('ToolUse'),
      ),
    stop,
  ])

  await withDelegation(
    provider,
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore
      const reply = InputId.make('reply')

      yield* loop.submit(thread, 'Count the files.', 'Interrupt')

      yield* loop.run(thread)

      yield* loop.submit(thread, 'The source folder.', 'Interrupt', reply)

      yield* loop.cancelInput(thread, reply)

      yield* loop.run(thread)

      expect(provider.requests).toHaveLength(1)

      expect((yield* store.read(thread)).at(-1)).toMatchObject({
        _tag: 'RunCancelled',
        runId: provider.requestAt(0).runId,
      })
    }),
  )
})

test('cancels the waiting run that a queued input would join, so the input never runs', async () => {
  const provider = scriptedProvider([
    () =>
      Stream.make(
        toolCall('delegate', 'task-files', { task: 'Count the files.' }),
        responseEnded('ToolUse'),
      ),
    stop,
  ])

  await withDelegation(
    provider,
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore
      const later = InputId.make('later')

      yield* loop.submit(thread, 'Measure the project.', 'Interrupt')

      yield* loop.run(thread)

      yield* loop.submit(thread, 'Count the lines too.', 'Interrupt', later)

      yield* loop.cancelInput(thread, later)

      yield* loop.run(thread)

      const events = yield* store.read(thread)
      const { runId: waiting } = provider.requestAt(0)

      expect(provider.requests).toHaveLength(1)
      expect(pendingInput(events)).toEqual([])
      expect(projectPendingTasks(events, waiting)).toEqual([])

      expect(events.at(-1)).toMatchObject({ _tag: 'RunCancelled', runId: waiting })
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
    Option.some({ _tag: 'Failed', message: 'The worker stopped: The provider failed.' }),
  ],
]

test.each(resultCases)('reads the task result of %s', (_name, events, expected) => {
  expect(projectTaskResult(events, inputId)).toEqual(expected)
})
