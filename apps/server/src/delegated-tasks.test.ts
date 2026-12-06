import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import type { ModelRequest } from '@harness/agent-loop/model-provider'
import { projectPendingTasks } from '@harness/agent-loop/thread-status'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { ThreadCatalog, threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Context, Deferred, Effect, FileSystem, Layer, Option, Queue, Stream } from 'effect'
import type { Scope } from 'effect'
import { TestClock } from 'effect/testing'

import {
  assistantText,
  responseEnded,
  scriptedProvider,
  signal,
  toolCall,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { makeDelegatedTasks } from './delegated-tasks.ts'
import { ThreadExecution, threadExecutionLayer } from './thread-execution.ts'
import { projectTimeline } from './timeline.ts'
import { localWorkspace, WorkspaceReader } from './workspace.ts'

const task = 'Summarize the README.'

const project = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-delegation-' })
  const database = join(directory, 'threads.sqlite')
  const cwd = join(directory, 'project')

  yield* fs.makeDirectory(cwd)

  const id = yield* Effect.flatMap(ThreadCatalog, (catalog) =>
    catalog.create({
      cwd,
      systemPrompt: 'Fixture system prompt.',
      model: 'stub',
      thinking: 'low',
      speed: 'standard',
      toolMode: 'direct',
    }),
  ).pipe(Effect.provide(threadCatalogLayer(database)))

  const events = (thread: ThreadId) =>
    Effect.flatMap(ThreadStore, (store) => store.read(thread)).pipe(
      Effect.provide(ThreadStore.sqlite(database)),
    )

  const saved = (thread: ThreadId) =>
    Effect.flatMap(ThreadCatalog, (catalog) => catalog.find(thread)).pipe(
      Effect.provide(threadCatalogLayer(database)),
      Effect.map(Option.getOrThrow),
    )

  return { database, cwd, id, events, saved }
})

const serve = (database: string, provider: ReturnType<typeof scriptedProvider>) =>
  Layer.build(
    threadExecutionLayer(database, () => provider.layer).pipe(Layer.provide(BunServices.layer)),
  ).pipe(Effect.map(Context.get(ThreadExecution)))

const run = <A, E>(program: Effect.Effect<A, E, FileSystem.FileSystem | Scope.Scope>) =>
  Effect.runPromise(
    program.pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.timeout('30 seconds')),
  )

const delegate = () =>
  Stream.make(toolCall('delegate', 'summarize', { task }), responseEnded('ToolUse'))

const capture = (requested: Deferred.Deferred<ModelRequest>) => (request: ModelRequest) =>
  Stream.fromEffect(Deferred.succeed(requested, request)).pipe(
    Stream.drain,
    Stream.concat(Stream.make(responseEnded())),
  )

test('runs a delegated task in a worker thread and returns its result to the same run', async () => {
  const continued = Deferred.makeUnsafe<ModelRequest>()

  const provider = scriptedProvider([
    delegate,
    () => Stream.make(assistantText('The README describes a harness.'), responseEnded()),
    capture(continued),
  ])

  const result = await run(
    Effect.gen(function* () {
      const { database, cwd, id, saved } = yield* project
      const execution = yield* serve(database, provider)

      yield* execution.submit({ id, inputId: InputId.make('measure'), text: 'Read the docs.' })

      const last = yield* Deferred.await(continued)

      const row = yield* saved(provider.requestAt(1).threadId)

      return { cwd, id, last, worker: provider.requestAt(1), row }
    }),
  )

  const first = provider.requestAt(0)

  expect(first.tools.map(({ name }) => name)).toContain('delegate')

  expect(result.worker.threadId).not.toBe(result.id)
  expect(result.worker.tools.map(({ name }) => name)).not.toContain('delegate')
  expect(result.worker.systemPrompt).toBe(first.systemPrompt)
  expect(result.worker.messages).toMatchObject([{ _tag: 'UserMessage', text: task }])

  expect(result.row).toMatchObject({ coordinator: result.id, cwd: result.cwd, model: 'stub' })

  expect(result.last.threadId).toBe(result.id)
  expect(result.last.runId).toBe(first.runId)

  expect(result.last.messages.at(-1)).toEqual({
    _tag: 'ToolResult',
    toolCallId: ToolCallId.make('summarize'),
    outcome: { _tag: 'Completed', content: 'The README describes a harness.' },
  })
})

const runId = RunId.make('parked-run')
const responseId = ResponseId.make('parked-response')
const toolCallId = ToolCallId.make('summarize')
const worker = ThreadId.make('saved-worker')

const parked: ReadonlyArray<ThreadEventData> = [
  {
    _tag: 'InputQueued',
    attachments: [],
    inputId: InputId.make('measure'),
    text: 'Read the docs.',
    delivery: 'Interrupt',
  },
  { _tag: 'InputAccepted', runId, inputId: InputId.make('measure') },
  {
    _tag: 'ItemCompleted',
    runId,
    responseId,
    item: { _tag: 'ToolCall', name: 'delegate', toolCallId, arguments: { task } },
  },
  {
    _tag: 'ResponseEnded',
    runId,
    responseId,
    model: 'stub',
    usage: { input: 30, output: 18, cacheRead: 0, cacheWrite: 0 },
    promptCharacters: 411,
  },
  { _tag: 'TaskDelegated', runId, toolCallId, worker, task },
]

test('shows a pending task as a started delegate call with its task text', () => {
  const history = parked.map((event, index): ThreadEvent => ({
    ...event,
    sequence: index + 1,
    recordedAt: (index + 1) * 100,
  }))

  expect(projectTimeline(history)).toEqual([
    { _tag: 'Message', sequence: 2, role: 'User', text: 'Read the docs.' },
    {
      _tag: 'Work',
      sequence: 5,
      open: true,
      startedAt: 200,
      finishedAt: null,
      steps: [
        {
          _tag: 'Tool',
          sequence: 5,
          kind: 'Task',
          name: 'delegate',
          target: task,
          status: 'Running',
          startedAt: 500,
          finishedAt: null,
        },
      ],
    },
  ])
})

test('reports a coordinator with a pending task as running in the thread list and detail', async () => {
  const { detail, summary } = await run(
    Effect.gen(function* () {
      const { database, id } = yield* project

      yield* Effect.flatMap(ThreadStore, (store) => store.appendBatch(id, parked)).pipe(
        Effect.provide(ThreadStore.sqlite(database)),
      )

      const reader = yield* WorkspaceReader.pipe(Effect.provide(localWorkspace(database)))
      const detail = yield* reader.GetThread({ id })
      const workspace = yield* reader.readWorkspace()

      return { detail, summary: workspace.threads.find((thread) => thread.id === id) }
    }),
  )

  expect(detail).toMatchObject({ status: 'Running', runId })
  expect(summary?.status).toBe('Running')
})

test('starts the worker of a saved pending task when the server starts', async () => {
  const continued = Deferred.makeUnsafe<ModelRequest>()

  const provider = scriptedProvider([
    () => Stream.make(assistantText('Recovered summary.'), responseEnded()),
    capture(continued),
  ])

  const result = await run(
    Effect.gen(function* () {
      const { database, id, saved } = yield* project

      yield* Effect.flatMap(ThreadStore, (store) => store.appendBatch(id, parked)).pipe(
        Effect.provide(ThreadStore.sqlite(database)),
      )

      yield* serve(database, provider)

      const last = yield* Deferred.await(continued)

      return { id, last, row: yield* saved(worker) }
    }),
  )

  expect(provider.requestAt(0).threadId).toBe(worker)
  expect(result.row.coordinator).toBe(result.id)
  expect(result.last.threadId).toBe(result.id)
  expect(result.last.runId).toBe(runId)

  expect(result.last.messages.at(-1)).toEqual({
    _tag: 'ToolResult',
    toolCallId,
    outcome: { _tag: 'Completed', content: 'Recovered summary.' },
  })
})

const taskInput = InputId.make('task:summarize')
const workerRun = RunId.make('worker-run')
const workerResponse = ResponseId.make('worker-response')
const question = ToolCallId.make('question')

const usage = { input: 30, output: 18, cacheRead: 0, cacheWrite: 0 }

const accepted: ReadonlyArray<ThreadEventData> = [
  { _tag: 'InputQueued', attachments: [], inputId: taskInput, text: task, delivery: 'Interrupt' },
  { _tag: 'InputAccepted', runId: workerRun, inputId: taskInput },
]

const asked: ReadonlyArray<ThreadEventData> = [
  ...accepted,
  {
    _tag: 'ItemCompleted',
    runId: workerRun,
    responseId: workerResponse,
    item: {
      _tag: 'ToolCall',
      name: 'ask',
      toolCallId: question,
      arguments: { question: 'Which file?' },
    },
  },
  {
    _tag: 'ResponseEnded',
    runId: workerRun,
    responseId: workerResponse,
    model: 'stub',
    usage,
    promptCharacters: 411,
  },
  {
    _tag: 'QuestionAsked',
    runId: workerRun,
    toolCallId: question,
    question: 'Which file?',
    options: [],
  },
]

const summarized: ReadonlyArray<ThreadEventData> = [
  {
    _tag: 'ItemCompleted',
    runId: workerRun,
    responseId: ResponseId.make('worker-summary'),
    item: { _tag: 'AssistantText', text: 'Saved summary.' },
  },
  {
    _tag: 'ResponseEnded',
    runId: workerRun,
    responseId: ResponseId.make('worker-summary'),
    model: 'stub',
    usage,
    promptCharacters: 411,
  },
  { _tag: 'RunEnded', runId: workerRun },
]

const save = (database: string, thread: ThreadId, data: ReadonlyArray<ThreadEventData>) =>
  Effect.flatMap(ThreadStore, (store) => store.appendBatch(thread, data)).pipe(
    Effect.provide(ThreadStore.sqlite(database)),
  )

const savedTask = (history: ReadonlyArray<ThreadEventData>) =>
  Effect.gen(function* () {
    const fixture = yield* project

    yield* save(fixture.database, fixture.id, parked)

    yield* Effect.flatMap(ThreadCatalog, (catalog) =>
      catalog.createWorker(worker, fixture.id),
    ).pipe(Effect.provide(threadCatalogLayer(fixture.database)))

    yield* save(fixture.database, worker, history)

    return fixture
  })

const taskResult = (request: ModelRequest) => request.messages.at(-1)

test('continues a saved worker run without submitting its task again', async () => {
  const continued = Deferred.makeUnsafe<ModelRequest>()

  const provider = scriptedProvider([
    () => Stream.make(assistantText('Recovered summary.'), responseEnded()),
    capture(continued),
  ])

  const result = await run(
    Effect.gen(function* () {
      const { database, events } = yield* savedTask(accepted)

      yield* serve(database, provider)

      return { last: yield* Deferred.await(continued), worker: yield* events(worker) }
    }),
  )

  expect(provider.requestAt(0)).toMatchObject({ threadId: worker, runId: workerRun })
  expect(result.worker.filter(({ _tag }) => _tag === 'InputQueued')).toHaveLength(1)

  expect(taskResult(result.last)).toMatchObject({
    toolCallId,
    outcome: { _tag: 'Completed', content: 'Recovered summary.' },
  })
})

test('continues a coordinator whose last task result was saved before the server stopped', async () => {
  const continued = Deferred.makeUnsafe<ModelRequest>()
  const provider = scriptedProvider([capture(continued)])

  const last = await run(
    Effect.gen(function* () {
      const { database, id } = yield* project

      yield* save(database, id, [
        ...parked,
        { _tag: 'TaskFinished', runId, toolCallId },
        {
          _tag: 'ToolCallFinished',
          runId,
          toolCallId,
          outcome: { _tag: 'Completed', content: 'Saved summary.' },
        },
      ])

      yield* serve(database, provider)

      return yield* Deferred.await(continued)
    }),
  )

  expect(last.runId).toBe(runId)

  expect(taskResult(last)).toMatchObject({
    toolCallId,
    outcome: { _tag: 'Completed', content: 'Saved summary.' },
  })
})

test('continues the coordinator when a worker that waits for an answer is cancelled', async () => {
  const continued = Deferred.makeUnsafe<ModelRequest>()
  const provider = scriptedProvider([capture(continued)])

  const last = await run(
    Effect.gen(function* () {
      const { database } = yield* savedTask(asked)
      const execution = yield* serve(database, provider)

      yield* execution.cancel(worker, workerRun)

      return yield* Deferred.await(continued)
    }).pipe(Effect.provide(TestClock.layer())),
  )

  expect(taskResult(last)).toMatchObject({
    toolCallId,
    outcome: { _tag: 'Failed', message: 'The worker run was cancelled before it finished.' },
  })
})

test('continues the coordinator when another process finishes its worker', async () => {
  const continued = Deferred.makeUnsafe<ModelRequest>()
  const provider = scriptedProvider([capture(continued)])

  const last = await run(
    Effect.gen(function* () {
      const { database } = yield* savedTask(asked)

      yield* serve(database, provider)

      yield* save(database, worker, [
        {
          _tag: 'QuestionAnswered',
          runId: workerRun,
          toolCallId: question,
          inputId: InputId.make('answer'),
          text: 'The README.',
        },
        {
          _tag: 'ToolCallFinished',
          runId: workerRun,
          toolCallId: question,
          outcome: { _tag: 'Completed', content: 'The README.' },
        },
        ...summarized,
      ])

      yield* TestClock.adjust('1 second')

      return yield* Deferred.await(continued)
    }).pipe(Effect.provide(TestClock.layer())),
  )

  expect(taskResult(last)).toMatchObject({
    toolCallId,
    outcome: { _tag: 'Completed', content: 'Saved summary.' },
  })
})

test('tries a coordinator continuation again on the next tick when the first attempt changed nothing', async () => {
  const result = await run(
    Effect.gen(function* () {
      const { database, id } = yield* savedTask([...accepted, ...summarized])
      const attempts = yield* Queue.unbounded<ThreadId>()

      const tasks = yield* makeDelegatedTasks(database, threadCatalogLayer(database), {
        submit: () => Effect.succeed(taskInput),
        resume: (thread) => Effect.asVoid(Queue.offer(attempts, thread)),
        cancel: () => Effect.void,
        cancelInput: () => Effect.void,
        isRunning: () => false,
      })

      yield* Effect.forkScoped(tasks.watch)

      const first = yield* Queue.take(attempts)

      yield* TestClock.adjust('1 second')

      return { id, attempts: [first, yield* Queue.take(attempts)] }
    }).pipe(Effect.provide(TestClock.layer())),
  )

  expect(result.attempts).toEqual([result.id, result.id])
})

test('binds the worker run to the provider account of the coordinator run', async () => {
  const requested = Deferred.makeUnsafe<ModelRequest>()

  const provider = scriptedProvider([
    () =>
      Stream.make(
        { _tag: 'AccountBound' as const, account: 'acct-coordinator' },
        toolCall('delegate', 'summarize', { task }),
        responseEnded('ToolUse'),
      ),
    capture(requested),
  ])

  const result = await run(
    Effect.gen(function* () {
      const { database, id, events } = yield* project
      const execution = yield* serve(database, provider)

      yield* execution.submit({ id, inputId: InputId.make('measure'), text: 'Read the docs.' })

      const request = yield* Deferred.await(requested)

      return { id, request, worker: yield* events(request.threadId) }
    }),
  )

  expect(result.request.threadId).not.toBe(result.id)
  expect(result.request.account).toEqual(Option.some('acct-coordinator'))

  expect(result.worker).toContainEqual(
    expect.objectContaining({ _tag: 'ProviderAccountBound', account: 'acct-coordinator' }),
  )
})

test('cancels the worker run when the coordinator run is cancelled', async () => {
  const entered = Deferred.makeUnsafe<void>()

  const provider = scriptedProvider([
    delegate,
    () => Stream.fromEffect(signal(entered).pipe(Effect.andThen(Effect.never))),
  ])

  const result = await run(
    Effect.gen(function* () {
      const { database, id, events } = yield* project
      const execution = yield* serve(database, provider)

      yield* execution.submit({ id, inputId: InputId.make('measure'), text: 'Read the docs.' })

      yield* Deferred.await(entered)

      const waiting = yield* events(id)

      yield* execution.cancel(id, provider.requestAt(0).runId)

      return {
        waiting,
        coordinator: yield* events(id),
        worker: yield* events(provider.requestAt(1).threadId),
      }
    }),
  )

  expect(projectPendingTasks(result.waiting)).toMatchObject([{ toolCallId: 'summarize', task }])

  expect(result.coordinator.slice(result.waiting.length)).toMatchObject([
    { _tag: 'TaskFinished', toolCallId: 'summarize' },
    { _tag: 'ToolCallFinished', toolCallId: 'summarize', outcome: { _tag: 'Cancelled' } },
    { _tag: 'RunCancelled', runId: provider.requestAt(0).runId },
  ])

  expect(result.worker.at(-1)).toMatchObject({
    _tag: 'RunCancelled',
    runId: provider.requestAt(1).runId,
  })
})
