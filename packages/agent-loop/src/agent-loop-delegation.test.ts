import { expect, test } from 'bun:test'

import { InputId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { Deferred, Effect, Fiber, Layer, Option, Stream } from 'effect'

import {
  assistantText,
  hold,
  loopLayer,
  responseEnded,
  runWithLoop,
  scriptedProvider,
  stop,
  testTool,
  thread,
  toolCall,
  withOtherProvider,
} from './agent-loop.fixture.ts'
import { AgentLoop } from './agent-loop.ts'
import { retiredModel } from './model-provider.ts'
import { cancelSavedRun } from './run-cancellation.ts'
import {
  messageInputId,
  projectStoppedTasks,
  projectWorkerReply,
  TaskDelegation,
  taskInputId,
} from './task-delegation.ts'
import type { WorkerReply } from './task-delegation.ts'
import { pendingInput } from './thread-projections.ts'
import { projectOpenTasks, projectPendingCalls, projectThreadStatus } from './thread-status.ts'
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
      const [files, tests] = projectOpenTasks(parked).map(({ task }) => task)

      expect(provider.requests).toHaveLength(1)

      expect(provider.requestAt(0).tools.map(({ name }) => name)).toEqual([
        'exec',
        'wait',
        'ask',
        'delegate',
        'message_worker',
      ])

      expect(projectPendingCalls(parked)).toMatchObject([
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
                'One response can make at most 2 worker calls. Make the rest after these return.',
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

      expect(projectPendingCalls(yield* store.read(thread))).toMatchObject([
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
          outcome: {
            _tag: 'Completed',
            content: `Worker ${files.worker} finished:\n\nLooking.\n\nSeven files.`,
          },
        },
        {
          _tag: 'ToolResult',
          toolCallId: 'task-tests',
          outcome: {
            _tag: 'Completed',
            content: `Worker ${tests.worker} finished:\n\nNine tests.`,
          },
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

      expect(projectOpenTasks(cancelled)).toEqual([])

      expect(cancelled.slice(parked.length)).toMatchObject([
        { _tag: 'TaskFinished', toolCallId: 'task-files' },
        { _tag: 'ToolCallFinished', toolCallId: 'task-files', outcome: { _tag: 'Cancelled' } },
        { _tag: 'TaskFinished', toolCallId: 'task-tests' },
        { _tag: 'ToolCallFinished', toolCallId: 'task-tests', outcome: { _tag: 'Cancelled' } },
        { _tag: 'RunCancelled', runId },
      ])

      expect(projectStoppedTasks(cancelled, runId)).toMatchObject([
        { inputId: 'task:task-files', text: 'Count the files.' },
        { inputId: 'task:task-tests', text: 'Count the tests.' },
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
        toolCall('ask', 'question', { questions: [{ question: 'Which folder?' }] }),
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
      const [files] = projectPendingCalls(parked)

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
      expect(projectPendingCalls(answered)).toMatchObject([{ toolCallId: 'task-files' }])

      if (files === undefined) {
        return
      }

      yield* loop.submit(
        files.worker,
        'Count the files.',
        'Interrupt',
        taskInputId(files.toolCallId),
      )

      yield* loop.run(files.worker)

      yield* loop.run(thread)

      expect(provider.requestAt(2).messages.slice(2)).toMatchObject([
        {
          _tag: 'ToolResult',
          toolCallId: 'task-files',
          outcome: {
            _tag: 'Completed',
            content: `Worker ${files.worker} finished:\n\nSeven files.`,
          },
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

      expect(projectWorkerReply(events, { worker: thread, inputId: task })).toEqual(
        Option.some({
          _tag: 'Stopped',
          outcome: {
            _tag: 'Failed',
            message: 'Worker thread was cancelled before it finished.',
          },
        }),
      )
    }),
  )
})

test('keeps a withdrawn input out of every later run, whatever a client repeats for it', async () => {
  const provider = scriptedProvider([stop])

  await withDelegation(
    provider,
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore
      const withdrawn = taskInputId(ToolCallId.make('closed'))
      const open = taskInputId(ToolCallId.make('open'))

      yield* loop.submit(thread, 'Count the files.', 'Interrupt', withdrawn)

      yield* loop.withdrawInput(thread, withdrawn)

      yield* loop.withdrawInput(thread, withdrawn)

      yield* loop.cancelInput(thread, withdrawn)

      yield* loop.submit(thread, 'Count the files.', 'Interrupt', withdrawn)

      yield* loop.submit(thread, 'Count the tests.', 'Interrupt', open)

      yield* loop.run(thread)

      expect(provider.requestAt(0).messages).toEqual([
        { _tag: 'UserMessage', text: 'Count the tests.', attachments: [], mentions: [] },
      ])

      expect((yield* store.read(thread)).slice(0, 4)).toMatchObject([
        { _tag: 'InputQueued', inputId: withdrawn },
        { _tag: 'InputWithdrawn', inputId: withdrawn },
        { _tag: 'InputQueued', inputId: open },
        { _tag: 'InputAccepted', inputId: open },
      ])
    }),
  )
})

test('cancels the run that accepted a task input and no later run of the worker', async () => {
  const provider = scriptedProvider([
    answer('Seven files.'),
    () =>
      Stream.make(
        toolCall('ask', 'question', { questions: [{ question: 'Which folder?' }] }),
        responseEnded('ToolUse'),
      ),
    () =>
      Stream.make(
        toolCall('ask', 'question', { questions: [{ question: 'Which folder?' }] }),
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
        toolCall('ask', 'question', { questions: [{ question: 'Which folder?' }] }),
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
      expect(projectOpenTasks(events, waiting)).toEqual([])

      expect(events.at(-1)).toMatchObject({ _tag: 'RunCancelled', runId: waiting })
    }),
  )
})

const delegateFiles = () =>
  Stream.make(
    toolCall('delegate', 'task-files', { task: 'Count the files.' }),
    responseEnded('ToolUse'),
  )

const delegatePair = () =>
  Stream.make(
    toolCall('delegate', 'task-files', { task: 'Count the files.' }),
    toolCall('delegate', 'task-tests', { task: 'Count the tests.' }),
    responseEnded('ToolUse'),
  )

const askFolder = () =>
  Stream.make(
    toolCall('ask', 'question', {
      questions: [{ question: 'Which folder?', options: [{ label: 'src' }, { label: 'test' }] }],
    }),
    responseEnded('ToolUse'),
  )

const delegated = (events: ReadonlyArray<ThreadEvent>) => {
  const task = events.find((event) => event._tag === 'TaskDelegated')

  if (task?._tag !== 'TaskDelegated') {
    throw new Error('Expected a delegated task')
  }

  return task
}

const startWorker = Effect.gen(function* () {
  const loop = yield* AgentLoop
  const store = yield* ThreadStore

  yield* loop.submit(thread, 'Measure the project.', 'Interrupt')

  yield* loop.run(thread)

  const { worker, task, toolCallId } = delegated(yield* store.read(thread))

  yield* loop.submit(worker, task, 'Interrupt', taskInputId(toolCallId))

  yield* loop.run(worker)

  return worker
})

const taskEvents = (events: ReadonlyArray<ThreadEvent>) =>
  events.filter(
    ({ _tag }) =>
      _tag === 'TaskDelegated' ||
      _tag === 'WorkerMessaged' ||
      _tag === 'TaskAsked' ||
      _tag === 'TaskFinished',
  )

test('gives a worker question to the coordinator and finishes the task with the reply to its message', async () => {
  const provider: ReturnType<typeof scriptedProvider> = scriptedProvider([
    delegateFiles,
    askFolder,
    () =>
      Stream.make(
        toolCall('message_worker', 'reply', {
          worker: provider.requestAt(1).threadId,
          text: ' The source folder. ',
        }),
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
      const worker = yield* startWorker

      yield* loop.run(thread)

      const messaged = yield* store.read(thread)

      yield* loop.run(thread)

      expect(yield* store.read(thread)).toEqual(messaged)

      expect(provider.requestAt(2).messages.at(-1)).toEqual({
        _tag: 'ToolResult',
        toolCallId: ToolCallId.make('task-files'),
        outcome: {
          _tag: 'Completed',
          content: `Worker ${worker} asks:\n\nWhich folder?\n\nOptions:\n- src\n- test`,
        },
      })

      expect(taskEvents(messaged)).toMatchObject([
        { _tag: 'TaskDelegated', toolCallId: 'task-files', worker },
        {
          _tag: 'TaskAsked',
          toolCallId: 'task-files',
          questions: [
            {
              question: 'Which folder?',
              field: 'SingleChoice',
              options: [{ label: 'src' }, { label: 'test' }],
            },
          ],
        },
        { _tag: 'WorkerMessaged', toolCallId: 'reply', worker, text: 'The source folder.' },
      ])

      expect(projectThreadStatus(messaged, 0, false)).toMatchObject({ status: 'Running' })

      yield* loop.submit(
        worker,
        'The source folder.',
        'Interrupt',
        messageInputId(ToolCallId.make('reply')),
      )

      yield* loop.run(worker)

      yield* loop.run(thread)

      expect(provider.requestAt(3).runId).toBe(provider.requestAt(1).runId)

      expect(provider.requestAt(3).messages.at(-1)).toEqual({
        _tag: 'ToolResult',
        toolCallId: ToolCallId.make('question'),
        outcome: { _tag: 'Completed', content: 'The source folder.' },
      })

      expect(provider.requestAt(4).messages.at(-1)).toEqual({
        _tag: 'ToolResult',
        toolCallId: ToolCallId.make('reply'),
        outcome: { _tag: 'Completed', content: `Worker ${worker} finished:\n\nSeven files.` },
      })

      const finished = yield* store.read(thread)
      const { runId } = provider.requestAt(0)

      expect(taskEvents(finished).slice(3)).toMatchObject([
        { _tag: 'TaskFinished', toolCallId: 'task-files' },
      ])

      expect(projectStoppedTasks(finished, runId)).toEqual([])
      expect(finished.at(-1)).toMatchObject({ _tag: 'RunEnded', runId })
    }),
  )
})

test('answers a worker before its sibling returns and keeps both results on the same run', async () => {
  const provider: ReturnType<typeof scriptedProvider> = scriptedProvider([
    delegatePair,
    askFolder,
    () =>
      Stream.make(
        toolCall('message_worker', 'reply', {
          worker: provider.requestAt(1).threadId,
          text: 'src',
        }),
        toolCall('delegate', 'extra', { task: 'Count the lines.' }),
        responseEnded('ToolUse'),
      ),
    answer('Seven files.'),
    answer('Nine tests.'),
    stop,
  ])

  await withDelegation(
    provider,
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore
      const worker = yield* startWorker

      yield* loop.run(thread)

      const messaged = yield* store.read(thread)
      const [reply, sibling] = projectPendingCalls(messaged)

      expect([reply, sibling]).toMatchObject([
        { _tag: 'WorkerMessaged', worker, toolCallId: 'reply', text: 'src' },
        { _tag: 'TaskDelegated', toolCallId: 'task-tests' },
      ])

      expect(messaged).toContainEqual(
        expect.objectContaining({
          _tag: 'ToolCallFinished',
          toolCallId: 'extra',
          outcome: expect.objectContaining({ _tag: 'Failed' }),
        }),
      )

      if (sibling?._tag !== 'TaskDelegated') {
        throw new Error('Expected the second worker to keep its task.')
      }

      yield* loop.submit(worker, 'src', 'Interrupt', messageInputId(ToolCallId.make('reply')))

      yield* loop.run(worker)

      yield* loop.run(thread)

      expect(provider.requests).toHaveLength(4)

      yield* loop.submit(sibling.worker, sibling.task, 'Interrupt', taskInputId(sibling.toolCallId))

      yield* loop.run(sibling.worker)

      yield* loop.run(thread)

      const last = provider.requestAt(5)

      expect(last.runId).toBe(provider.requestAt(0).runId)

      expect(last.messages.filter(({ _tag }) => _tag === 'ToolResult')).toMatchObject([
        {
          toolCallId: 'task-files',
          outcome: { content: expect.stringContaining('Which folder?') },
        },
        {
          toolCallId: 'task-tests',
          outcome: { content: `Worker ${sibling.worker} finished:\n\nNine tests.` },
        },
        { toolCallId: 'reply', outcome: { content: `Worker ${worker} finished:\n\nSeven files.` } },
        { toolCallId: 'extra', outcome: { _tag: 'Failed' } },
      ])

      expect((yield* store.read(thread)).at(-1)).toMatchObject({ _tag: 'RunEnded' })
    }),
  )
})

test('resumes an escalated worker question on user input without waiting for a busy worker', async () => {
  const provider: ReturnType<typeof scriptedProvider> = scriptedProvider([
    delegatePair,
    askFolder,
    askFolder,
    () =>
      Stream.make(
        toolCall('message_worker', 'busy', { worker: sibling, text: 'Hurry up.' }),
        toolCall('message_worker', 'reply', {
          worker: provider.requestAt(1).threadId,
          text: 'src',
        }),
        responseEnded('ToolUse'),
      ),
  ])

  let sibling: ThreadId

  await withDelegation(
    provider,
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore
      const worker = yield* startWorker

      yield* loop.run(thread)

      const waiting = yield* store.read(thread)

      expect(projectThreadStatus(waiting, 0, false)).toMatchObject({ status: 'Waiting' })

      const [running] = projectPendingCalls(waiting)

      if (!running) {
        throw new Error('Expected the second worker to keep its task.')
      }

      sibling = running.worker

      yield* loop.run(thread)

      expect(provider.requests).toHaveLength(3)

      yield* loop.submit(thread, 'src', 'Interrupt')

      yield* loop.run(thread)

      const resumed = yield* store.read(thread)

      expect(projectPendingCalls(resumed)).toMatchObject([
        { _tag: 'WorkerMessaged', worker, text: 'src' },
        { _tag: 'TaskDelegated', worker: sibling, toolCallId: 'task-tests' },
      ])

      expect(resumed).toContainEqual(
        expect.objectContaining({
          _tag: 'ToolCallFinished',
          toolCallId: 'busy',
          outcome: expect.objectContaining({ _tag: 'Failed' }),
        }),
      )

      yield* loop.cancel(thread)

      expect((yield* store.read(thread)).slice(resumed.length)).toMatchObject([
        { _tag: 'TaskFinished', toolCallId: 'task-files' },
        { _tag: 'ToolCallFinished', toolCallId: 'reply', outcome: { _tag: 'Cancelled' } },
        { _tag: 'TaskFinished', toolCallId: 'task-tests' },
        { _tag: 'ToolCallFinished', toolCallId: 'task-tests', outcome: { _tag: 'Cancelled' } },
        { _tag: 'RunCancelled' },
      ])
    }),
  )
})

test('parks after a text response and resumes the same run only when the sibling replies', async () => {
  const provider = scriptedProvider([
    delegatePair,
    askFolder,
    answer('I need to check.'),
    answer('Nine tests.'),
    stop,
  ])

  await withDelegation(
    provider,
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      yield* startWorker

      yield* loop.run(thread)

      yield* loop.run(thread)

      const parked = yield* store.read(thread)
      const pending = projectPendingCalls(parked)

      expect(provider.requests).toHaveLength(3)
      expect(pending).toMatchObject([{ toolCallId: 'task-tests' }])
      expect(parked.at(-1)).toMatchObject({ _tag: 'ResponseEnded', decision: 'End' })

      const sibling = delegated(pending)

      yield* loop.submit(sibling.worker, sibling.task, 'Interrupt', taskInputId(sibling.toolCallId))

      yield* loop.run(sibling.worker)

      yield* loop.run(thread)

      const resumed = provider.requestAt(4)

      expect(resumed.runId).toBe(provider.requestAt(0).runId)

      expect(resumed.messages).toContainEqual({
        _tag: 'ToolResult',
        toolCallId: ToolCallId.make('task-tests'),
        outcome: {
          _tag: 'Completed',
          content: `Worker ${sibling.worker} finished:\n\nNine tests.`,
        },
      })

      expect((yield* store.read(thread)).at(-1)).toMatchObject({
        _tag: 'RunEnded',
        runId: resumed.runId,
      })
    }),
  )
})

test('shows a coordinator failure and lets the user retry while a sibling is pending', async () => {
  const provider: ReturnType<typeof scriptedProvider> = scriptedProvider([
    delegatePair,
    askFolder,
    (request) =>
      Stream.make(
        assistantText('Checking the folder.'),
        toolCall('message_worker', 'task-files', { worker: request.threadId, text: 'src' }),
      ),
    () =>
      Stream.make(
        toolCall('message_worker', 'reply', {
          worker: provider.requestAt(1).threadId,
          text: 'src',
        }),
        responseEnded('ToolUse'),
      ),
  ])

  await withDelegation(
    provider,
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore
      const worker = yield* startWorker

      yield* Effect.result(loop.run(thread))

      expect(projectThreadStatus(yield* store.read(thread), 0, false)).toMatchObject({
        status: 'Failed',
        failure: { reason: 'DuplicateToolCall' },
      })

      yield* loop.requestContinuation(thread, InputId.make('retry'))

      yield* loop.run(thread)

      expect(projectPendingCalls(yield* store.read(thread))).toMatchObject([
        { _tag: 'WorkerMessaged', worker, text: 'src' },
        { _tag: 'TaskDelegated', toolCallId: 'task-tests' },
      ])
    }),
  )
})

test('counts an answer for a worker toward the worker call limit of a response', async () => {
  const provider: ReturnType<typeof scriptedProvider> = scriptedProvider([
    delegateFiles,
    askFolder,
    () =>
      Stream.make(
        toolCall('message_worker', 'reply', {
          worker: provider.requestAt(1).threadId,
          text: 'The source folder.',
        }),
        toolCall('delegate', 'task-tests', { task: 'Count the tests.' }),
        toolCall('delegate', 'task-lines', { task: 'Count the lines.' }),
        responseEnded('ToolUse'),
      ),
  ])

  await withDelegation(
    provider,
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore
      const worker = yield* startWorker

      yield* loop.run(thread)

      const events = yield* store.read(thread)

      expect(projectPendingCalls(events)).toMatchObject([
        { _tag: 'WorkerMessaged', toolCallId: 'reply', worker },
        { _tag: 'TaskDelegated', toolCallId: 'task-tests' },
      ])

      expect(events).toContainEqual(
        expect.objectContaining({
          _tag: 'ToolCallFinished',
          toolCallId: 'task-lines',
          outcome: {
            _tag: 'Failed',
            message:
              'One response can make at most 2 worker calls. Make the rest after these return.',
          },
        }),
      )
    }),
  )
})

test('delegates a new task to a finished worker and refuses a second message or an unknown worker', async () => {
  const provider: ReturnType<typeof scriptedProvider> = scriptedProvider([
    delegateFiles,
    answer('Seven files.'),
    () =>
      Stream.make(
        toolCall('message_worker', 'again', {
          worker: provider.requestAt(1).threadId,
          text: 'Count the tests too.',
        }),
        toolCall('message_worker', 'twice', {
          worker: provider.requestAt(1).threadId,
          text: 'Count the lines too.',
        }),
        toolCall('message_worker', 'stranger', { worker: 'other-thread', text: 'Count them.' }),
        responseEnded('ToolUse'),
      ),
    answer('Nine tests.'),
    stop,
  ])

  await withDelegation(
    provider,
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore
      const worker = yield* startWorker

      yield* loop.run(thread)

      expect(projectPendingCalls(yield* store.read(thread))).toMatchObject([
        { _tag: 'TaskDelegated', toolCallId: 'again', worker, task: 'Count the tests too.' },
      ])

      yield* loop.submit(
        worker,
        'Count the tests too.',
        'Interrupt',
        taskInputId(ToolCallId.make('again')),
      )

      yield* loop.run(worker)

      yield* loop.run(thread)

      expect(provider.requestAt(3).runId).not.toBe(provider.requestAt(1).runId)

      expect(provider.requestAt(3).messages).toMatchObject([
        { _tag: 'UserMessage', text: 'Count the files.' },
        { _tag: 'ModelResponse' },
        { _tag: 'UserMessage', text: 'Count the tests too.' },
      ])

      expect(provider.requestAt(4).messages.slice(-3)).toEqual([
        {
          _tag: 'ToolResult',
          toolCallId: ToolCallId.make('again'),
          outcome: { _tag: 'Completed', content: `Worker ${worker} finished:\n\nNine tests.` },
        },
        {
          _tag: 'ToolResult',
          toolCallId: ToolCallId.make('twice'),
          outcome: {
            _tag: 'Failed',
            message:
              'A worker takes one message at a time. Send the next message after this one returns.',
          },
        },
        {
          _tag: 'ToolResult',
          toolCallId: ToolCallId.make('stranger'),
          outcome: {
            _tag: 'Failed',
            message:
              'No worker has the ID other-thread. Use the worker ID from a delegate or message_worker result, or from a worker that the user mentions.',
          },
        },
      ])

      const settings = { model: 'stub', thinking: 'low', speed: 'fast' }

      expect(taskEvents(yield* store.read(thread))).toMatchObject([
        { _tag: 'TaskDelegated', toolCallId: 'task-files', worker, settings },
        { _tag: 'TaskFinished', toolCallId: 'task-files' },
        { _tag: 'TaskDelegated', toolCallId: 'again', worker, settings },
        { _tag: 'TaskFinished', toolCallId: 'again' },
      ])
    }),
  )
})

test('records the chosen worker settings and refuses a selection that no model accepts', async () => {
  const provider = scriptedProvider(
    [
      () =>
        Stream.make(
          toolCall('delegate', 'unknown', { task: 'Review.', model: 'missing' }),
          toolCall('delegate', 'thinking', { task: 'Review.', thinking: 'high' }),
          toolCall('delegate', 'speed', { task: 'Review.', model: 'stub-claude' }),
          toolCall('delegate', 'level', { task: 'Review.', thinking: 'extreme' }),
          toolCall('delegate', 'type', { task: 'Review.', model: 7 }),
          toolCall('delegate', 'other', {
            task: 'Review.',
            model: 'stub-claude',
            thinking: 'high',
            speed: 'standard',
          }),
          toolCall('delegate', 'same', { task: 'Count.' }),
          responseEnded('ToolUse'),
        ),
    ],
    withOtherProvider,
  )

  await withDelegation(
    provider,
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      yield* loop.submit(thread, 'Review the project.', 'Interrupt')

      yield* loop.run(thread)

      const events = yield* store.read(thread)

      expect(
        events.flatMap((event) =>
          event._tag === 'ToolCallFinished' && event.outcome._tag === 'Failed'
            ? [[event.toolCallId, event.outcome.message]]
            : [],
        ),
      ).toEqual([
        [
          'unknown',
          'No model has the ID missing. Set model to one of: stub, stub-claude, stub-mini.',
        ],
        ['thinking', 'Model stub does not accept high thinking. Set thinking to one of: low.'],
        ['speed', 'Model stub-claude does not accept fast speed. Set speed to one of: standard.'],
        [
          'level',
          'Invalid arguments for delegate: Expected "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"\n  at ["thinking"]',
        ],
        ['type', 'Invalid arguments for delegate: Expected string\n  at ["model"]'],
      ])

      const [other, same] = taskEvents(events)

      expect(other).toMatchObject({
        toolCallId: 'other',
        settings: { model: 'stub-claude', thinking: 'high', speed: 'standard' },
      })

      expect(same).toMatchObject({
        toolCallId: 'same',
        settings: { model: 'stub', thinking: 'low', speed: 'fast' },
      })
    }),
  )
})

test('lets a worker inherit the retired model of its coordinator but not name it', async () => {
  const provider = scriptedProvider(
    [
      () =>
        Stream.make(
          toolCall('delegate', 'named', { task: 'Review.', model: 'stub' }),
          toolCall('delegate', 'inherited', { task: 'Count.' }),
          responseEnded('ToolUse'),
        ),
    ],
    withOtherProvider.map((model) => (model.id === 'stub' ? retiredModel(model) : model)),
  )

  await withDelegation(
    provider,
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      yield* loop.submit(thread, 'Review the project.', 'Interrupt')

      yield* loop.run(thread)

      const events = yield* store.read(thread)

      expect(events).toContainEqual(
        expect.objectContaining({
          _tag: 'ToolCallFinished',
          toolCallId: 'named',
          outcome: {
            _tag: 'Failed',
            message: 'No model has the ID stub. Set model to one of: stub-claude, stub-mini.',
          },
        }),
      )

      expect(taskEvents(events)).toMatchObject([
        {
          _tag: 'TaskDelegated',
          toolCallId: 'inherited',
          settings: { model: 'stub', thinking: 'low', speed: 'fast' },
        },
      ])
    }),
  )
})

test('keeps a task open while the coordinator asks the user and finishes it when the run is cancelled', async () => {
  const provider = scriptedProvider([
    delegateFiles,
    askFolder,
    () =>
      Stream.make(
        toolCall('ask', 'escalated', { questions: [{ question: 'Which folder do you want?' }] }),
        responseEnded('ToolUse'),
      ),
  ])

  await withDelegation(
    provider,
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore
      const worker = yield* startWorker

      yield* loop.run(thread)

      const waiting = yield* store.read(thread)
      const { runId } = provider.requestAt(0)

      expect(projectThreadStatus(waiting, 0, false)).toMatchObject({
        status: 'Waiting',
        pendingQuestion: {
          toolCallId: 'escalated',
          questions: [{ question: 'Which folder do you want?' }],
        },
      })

      expect(projectOpenTasks(waiting)).toMatchObject([
        { task: { toolCallId: 'task-files' }, pending: undefined },
      ])

      yield* cancelSavedRun(thread, runId)

      const cancelled = yield* store.read(thread)

      expect(cancelled.slice(waiting.length)).toMatchObject([
        { _tag: 'TaskFinished', toolCallId: 'task-files' },
        { _tag: 'ToolCallFinished', toolCallId: 'escalated', outcome: { _tag: 'Cancelled' } },
        { _tag: 'RunCancelled', runId },
      ])

      expect(projectStoppedTasks(cancelled, runId)).toEqual([
        { worker, inputId: InputId.make('task:task-files'), text: 'Count the files.' },
      ])
    }),
  )
})

test('finishes a task that waits for an answer when the coordinator run ends', async () => {
  const provider = scriptedProvider([
    delegateFiles,
    askFolder,
    answer('The worker needs a folder.'),
  ])

  await withDelegation(
    provider,
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore
      const worker = yield* startWorker

      yield* loop.run(thread)

      const events = yield* store.read(thread)
      const { runId } = provider.requestAt(0)

      expect(events.slice(-2)).toMatchObject([
        { _tag: 'TaskFinished', toolCallId: 'task-files' },
        { _tag: 'RunEnded', runId },
      ])

      expect(projectStoppedTasks(events, runId)).toMatchObject([
        { worker, inputId: 'task:task-files' },
      ])
    }),
  )
})

test('finishes a task that waits for an answer when a running coordinator is cancelled', async () => {
  const streaming = Deferred.makeUnsafe<void>()
  const provider = scriptedProvider([delegateFiles, askFolder, () => hold(streaming)])

  await withDelegation(
    provider,
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore
      const worker = yield* startWorker
      const running = yield* loop.run(thread).pipe(Effect.forkScoped)

      yield* Deferred.await(streaming)

      yield* loop.cancel(thread)

      yield* Fiber.join(running)

      const events = yield* store.read(thread)
      const { runId } = provider.requestAt(0)

      expect(taskEvents(events).at(-1)).toMatchObject({
        _tag: 'TaskFinished',
        toolCallId: 'task-files',
      })

      expect(events.at(-1)).toMatchObject({ _tag: 'RunCancelled', runId })

      expect(projectStoppedTasks(events, runId)).toMatchObject([
        { worker, inputId: 'task:task-files' },
      ])
    }).pipe(Effect.scoped),
  )
})

const worker = ThreadId.make('worker')
const runId = RunId.make('worker-run')
const task = InputId.make('task:call')
const message = InputId.make('message:reply')
const failure = { reason: 'ProviderFailed', message: 'The provider failed.' } as const

const asked: ThreadEventData = {
  _tag: 'QuestionAsked',
  runId,
  toolCallId: ToolCallId.make('question'),
  questions: [{ question: 'Which folder?', field: 'ShortText', options: [] }],
}

const answered: ThreadEventData = {
  _tag: 'QuestionAnswered',
  runId,
  toolCallId: ToolCallId.make('question'),
  inputId: message,
  text: 'The source folder.',
}

const said = (text: string): ThreadEventData => ({
  _tag: 'ItemCompleted',
  runId,
  responseId: ResponseId.make(text),
  item: { _tag: 'AssistantText', text },
})

const history = (...data: ReadonlyArray<ThreadEventData>) =>
  [{ _tag: 'InputAccepted', runId, inputId: task } as const, ...data].map(
    (event, index): ThreadEvent => ({ ...event, sequence: index + 1, recordedAt: null }),
  )

const question: WorkerReply = {
  _tag: 'Asked',
  questions: [{ question: 'Which folder?', field: 'ShortText', options: [] }],
  outcome: { _tag: 'Completed', content: 'Worker worker asks:\n\nWhich folder?' },
}

const stopped = (outcome: WorkerReply['outcome']): Option.Option<WorkerReply> =>
  Option.some({ _tag: 'Stopped', outcome })

type ReplyCase = readonly [
  name: string,
  events: ReadonlyArray<ThreadEvent>,
  inputId: InputId,
  expected: Option.Option<WorkerReply>,
]

const replyCases: ReadonlyArray<ReplyCase> = [
  ['an open run', history(), task, Option.none()],
  [
    'a cancelled run',
    history({ _tag: 'RunCancelled', runId }),
    task,
    stopped({ _tag: 'Failed', message: 'Worker worker was cancelled before it finished.' }),
  ],
  [
    'a paused run',
    history({ _tag: 'RunPaused', runId, ...failure }),
    task,
    stopped({ _tag: 'Failed', message: 'Worker worker stopped: The provider failed.' }),
  ],
  [
    'a failed run',
    history({ _tag: 'RunEnded', runId, failure }),
    task,
    stopped({ _tag: 'Failed', message: 'Worker worker failed: The provider failed.' }),
  ],
  [
    'a run that ended without text',
    history({ _tag: 'RunEnded', runId }),
    task,
    stopped({ _tag: 'Completed', content: 'Worker worker finished without a final message.' }),
  ],
  [
    'a paused run that later ended',
    history({ _tag: 'RunPaused', runId, ...failure }, { _tag: 'RunEnded', runId }),
    task,
    stopped({ _tag: 'Failed', message: 'Worker worker stopped: The provider failed.' }),
  ],
  ['a run that asked a question', history(asked), task, Option.some(question)],
  [
    'a run that ended after its question',
    history(asked, answered, { _tag: 'RunEnded', runId }),
    task,
    Option.some(question),
  ],
  ['a message that the worker did not take', history(asked), message, Option.none()],
  [
    'a message that answered a question before the run ended',
    history(
      said('Which one?'),
      asked,
      answered,
      said('Seven files.'),
      {
        _tag: 'ResponseEnded',
        runId,
        responseId: ResponseId.make('Seven files.'),
        model: 'stub',
        decision: 'End',
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
        promptCharacters: 10,
      },
      { _tag: 'RunEnded', runId },
    ),
    message,
    stopped({ _tag: 'Completed', content: 'Worker worker finished:\n\nSeven files.' }),
  ],
  [
    'a message that the worker answered without text',
    history(said('Which one?'), asked, answered, { _tag: 'RunEnded', runId }),
    message,
    stopped({ _tag: 'Completed', content: 'Worker worker finished without a final message.' }),
  ],
  [
    'a message that a running worker accepted before it asked',
    history({ _tag: 'InputAccepted', runId, inputId: message }, asked),
    message,
    Option.some(question),
  ],
]

test.each(replyCases)('reads the worker reply of %s', (_name, events, inputId, expected) => {
  expect(projectWorkerReply(events, { worker, inputId })).toEqual(expected)
})

test('relays every question of a worker form with its options and choice rule', () => {
  const form: ThreadEventData = {
    _tag: 'QuestionAsked',
    runId,
    toolCallId: ToolCallId.make('question'),
    questions: [
      { question: 'Which folder?', field: 'ShortText', options: [] },
      {
        question: 'Which checks?',
        field: 'MultipleChoice',
        options: [{ label: 'lint', description: 'The Oxlint run.' }, { label: 'test' }],
      },
      { question: 'Commit now?', field: 'YesNo', options: [{ label: 'Yes' }, { label: 'No' }] },
    ],
  }

  expect(projectWorkerReply(history(form), { worker, inputId: task })).toMatchObject(
    Option.some({
      _tag: 'Asked',
      outcome: {
        _tag: 'Completed',
        content: [
          'Worker worker asks:',
          'Which folder?',
          'Which checks?',
          'Options (choose any that apply):\n- lint: The Oxlint run.\n- test',
          'Commit now?',
          'Answer yes or no.',
        ].join('\n\n'),
      },
    }),
  )
})
