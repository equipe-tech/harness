import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { AgentLoop } from '@harness/agent-loop/agent-loop'
import { ProviderError } from '@harness/agent-loop/model-provider'
import type { ModelRequest } from '@harness/agent-loop/model-provider'
import { serverDatabase, threadDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { projectPendingCalls } from '@harness/agent-loop/thread-status'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import {
  ThreadCatalog,
  threadCatalogLayer,
  withThreadLock,
} from '@harness/thread-runtime/thread-runtime'
import {
  Deferred,
  Effect,
  Exit,
  Fiber,
  FiberSet,
  FileSystem,
  Option,
  Queue,
  Scheduler,
  Stream,
} from 'effect'
import { TestClock } from 'effect/testing'

import {
  assistantText,
  hold,
  loopLayer,
  responseEnded,
  scriptedProvider,
  signal,
  toolCall,
  withOtherProvider,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { makeDelegatedTasks } from './delegated-tasks.ts'
import type { RunOwner } from './run-owner.ts'
import { pollUntil, run, serve, threadProject } from './scenario.test-utils.ts'
import { makeThreadCancellation } from './thread-cancellation.ts'
import { projectWork } from './timeline.ts'
import { localWorkspace, WorkspaceReader } from './workspace.ts'

const task = 'Summarize the README.'

const noCancellation = {
  cancel: () => Effect.succeedNone,
  cancelInput: () => Effect.succeedNone,
  withdrawInput: () => Effect.void,
}

const project = Effect.gen(function* () {
  const { database, cwd, id } = yield* threadProject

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
  expect(result.worker.tools.map(({ name }) => name)).toEqual(['exec', 'wait', 'ask'])
  expect(result.worker.systemPrompt).toBe(first.systemPrompt)
  expect(result.worker.messages).toMatchObject([{ _tag: 'UserMessage', text: task }])

  expect(result.row).toMatchObject({ coordinator: result.id, cwd: result.cwd, model: 'stub' })

  expect(result.last.threadId).toBe(result.id)
  expect(result.last.runId).toBe(first.runId)

  expect(result.last.messages.at(-1)).toEqual({
    _tag: 'ToolResult',
    toolCallId: ToolCallId.make('summarize'),
    outcome: {
      _tag: 'Completed',
      content: `Worker ${result.worker.threadId} finished:\n\nThe README describes a harness.`,
    },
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
    mentions: [],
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

  expect(projectWork(history).timeline).toEqual([
    {
      _tag: 'Message',
      sequence: 2,
      role: 'User',
      inputId: InputId.make('measure'),
      text: 'Read the docs.',
      sentAt: 200,
    },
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
    outcome: { _tag: 'Completed', content: 'Worker saved-worker finished:\n\nRecovered summary.' },
  })
})

test('starts the worker of a task saved under the prior task index and keeps that index', async () => {
  const requested = Deferred.makeUnsafe<ModelRequest>()
  const provider = scriptedProvider([capture(requested)])

  const result = await run(
    Effect.gen(function* () {
      const { database, id } = yield* project

      yield* Effect.flatMap(ThreadStore, (store) => store.appendBatch(id, parked)).pipe(
        Effect.provide(ThreadStore.sqlite(database)),
      )

      using db = new Database(database)

      db.run('DROP INDEX thread_events_worker_progress')

      db.run(`CREATE INDEX thread_events_task_progress ON thread_events (thread_id, sequence)
        WHERE CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag')
          IN ('TaskDelegated', 'TaskFinished', 'RunEnded', 'RunCancelled', 'RunPaused') END`)

      yield* serve(database, provider)

      const request = yield* Deferred.await(requested)

      const indexes = db
        .query<{ name: string }, []>(
          `SELECT name FROM sqlite_schema WHERE type = 'index' AND name LIKE 'thread_events_%_progress' ORDER BY name`,
        )
        .all()

      return { request, indexes }
    }),
  )

  expect(result.request.threadId).toBe(worker)

  expect(result.indexes).toEqual([
    { name: 'thread_events_task_progress' },
    { name: 'thread_events_worker_progress' },
  ])
})

const taskInput = InputId.make('task:summarize')
const workerRun = RunId.make('worker-run')
const workerResponse = ResponseId.make('worker-response')
const question = ToolCallId.make('question')

const usage = { input: 30, output: 18, cacheRead: 0, cacheWrite: 0 }

const acceptedTask = (
  inputId: InputId,
  runId: RunId,
  text: string,
): ReadonlyArray<ThreadEventData> => [
  {
    _tag: 'InputQueued',
    attachments: [],
    mentions: [],
    inputId,
    text,
    delivery: 'Interrupt',
  },
  { _tag: 'InputAccepted', runId, inputId },
]

const accepted = acceptedTask(taskInput, workerRun, task)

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
      arguments: { questions: [{ question: 'Which file?' }] },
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
    questions: [{ question: 'Which file?', field: 'ShortText', options: [] }],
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

const savedTask = (
  history: ReadonlyArray<ThreadEventData>,
  coordinator: ReadonlyArray<ThreadEventData> = parked,
) =>
  Effect.gen(function* () {
    const fixture = yield* project

    const saveWorker = (thread: ThreadId, data: ReadonlyArray<ThreadEventData>) =>
      Effect.flatMap(ThreadCatalog, (catalog) => catalog.prepareWorker(thread, fixture.id)).pipe(
        Effect.provide(threadCatalogLayer(fixture.database)),
        Effect.andThen(save(fixture.database, thread, data)),
      )

    yield* save(fixture.database, fixture.id, coordinator)

    yield* saveWorker(worker, history)

    return { ...fixture, saveWorker }
  })

const taskResult = (request: ModelRequest) => request.messages.at(-1)

test('holds a targeted interrupt until the worker replies and accepts it once in the coordinator run', async () => {
  const entered = Deferred.makeUnsafe<void>()
  const release = Deferred.makeUnsafe<void>()
  const continued = Deferred.makeUnsafe<ModelRequest>()
  const inputId = InputId.make('coordinator-correction')

  const provider = scriptedProvider([
    () =>
      Stream.fromEffectDrain(signal(entered).pipe(Effect.andThen(Deferred.await(release)))).pipe(
        Stream.concat(Stream.make(assistantText('Summary.'), responseEnded())),
      ),
    capture(continued),
  ])

  const result = await run(
    Effect.gen(function* () {
      const { database, id, events } = yield* savedTask(accepted)
      const execution = yield* serve(database, provider)
      const request = { id, inputId, runId, text: 'Focus on setup.' }

      yield* Deferred.await(entered)

      const denied = yield* Effect.flip(
        execution.steer({ ...request, id: worker, runId: workerRun }),
      )

      yield* execution.steer(request)

      const repeated = yield* execution.steer(request)
      const waiting = yield* events(id)

      yield* signal(release)

      return {
        waiting,
        denied,
        repeated,
        next: yield* Deferred.await(continued),
        history: yield* events(id),
      }
    }),
  )

  expect(result.denied.reason).toBe('WorkerThread')
  expect(result.repeated).toBe(inputId)

  expect(result.waiting.slice(parked.length)).toMatchObject([
    { _tag: 'InputQueued', inputId, steerRunId: runId },
  ])

  expect(result.next.runId).toBe(runId)

  expect(result.next.messages.slice(-2)).toMatchObject([
    { _tag: 'ToolResult', toolCallId, outcome: { _tag: 'Completed' } },
    { _tag: 'UserMessage', text: 'Focus on setup.' },
  ])

  expect(
    result.history.filter((event) => event._tag === 'InputAccepted' && event.inputId === inputId),
  ).toMatchObject([{ runId }])

  expect(provider.requests).toHaveLength(2)
})

test('Stop withdraws feedback waiting on a worker instead of transferring it to another run', async () => {
  const entered = Deferred.makeUnsafe<void>()
  const provider = scriptedProvider([() => hold(entered)])
  const inputId = InputId.make('pending-correction')

  const result = await run(
    Effect.gen(function* () {
      const { database, id, events } = yield* savedTask(accepted)
      const execution = yield* serve(database, provider)
      const request = { id, inputId, runId, text: 'Do not change the title.' }

      yield* Deferred.await(entered)

      yield* execution.steer(request)

      yield* execution.cancel(id, runId)

      return { rejected: yield* Effect.flip(execution.steer(request)), history: yield* events(id) }
    }),
  )

  expect(result.rejected.reason).toBe('RunChanged')

  expect(result.history.slice(parked.length)).toMatchObject([
    { _tag: 'InputQueued', inputId, steerRunId: runId },
    { _tag: 'InputWithdrawn', inputId },
    { _tag: 'TaskFinished', toolCallId },
    { _tag: 'ToolCallFinished', toolCallId, outcome: { _tag: 'Cancelled' } },
    { _tag: 'RunCancelled', runId },
  ])

  expect(provider.requests).toHaveLength(1)
})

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
    outcome: { _tag: 'Completed', content: 'Worker saved-worker finished:\n\nRecovered summary.' },
  })
})

const savedReplies: ReadonlyArray<readonly [name: string, reply: ThreadEventData]> = [
  ['task result', { _tag: 'TaskFinished', runId, toolCallId }],
  [
    'worker question',
    {
      _tag: 'TaskAsked',
      runId,
      toolCallId,
      questions: [{ question: 'Which file?', field: 'ShortText', options: [] }],
    },
  ],
]

test.each(savedReplies)(
  'continues a coordinator whose last %s was saved before the server stopped',
  async (_name, reply) => {
    const continued = Deferred.makeUnsafe<ModelRequest>()
    const provider = scriptedProvider([capture(continued)])

    const last = await run(
      Effect.gen(function* () {
        const { database, id } = yield* project

        yield* save(database, id, [
          ...parked,
          reply,
          {
            _tag: 'ToolCallFinished',
            runId,
            toolCallId,
            outcome: { _tag: 'Completed', content: 'Saved reply.' },
          },
        ])

        yield* serve(database, provider)

        return yield* Deferred.await(continued)
      }),
    )

    expect(last.runId).toBe(runId)

    expect(taskResult(last)).toMatchObject({
      toolCallId,
      outcome: { _tag: 'Completed', content: 'Saved reply.' },
    })
  },
)

test('continues the coordinator when the run of its worker is cancelled', async () => {
  const entered = Deferred.makeUnsafe<void>()
  const continued = Deferred.makeUnsafe<ModelRequest>()
  const provider = scriptedProvider([() => hold(entered), capture(continued)])

  const last = await run(
    Effect.gen(function* () {
      const { database } = yield* savedTask(accepted)
      const execution = yield* serve(database, provider)

      yield* Deferred.await(entered)

      yield* execution.cancel(worker, workerRun)

      return yield* Deferred.await(continued)
    }),
  )

  expect(taskResult(last)).toMatchObject({
    toolCallId,
    outcome: { _tag: 'Failed', message: 'Worker saved-worker was cancelled before it finished.' },
  })
})

const nextMaintenance = TestClock.testClockWith((clock) =>
  TestClock.withLive(
    pollUntil(
      Effect.sync(() => clock.stateUnsafe().sleeps[0]?.[0]),
      (at) => at !== undefined,
    ),
  ),
)

const watchIdle = Effect.fnUntraced(function* (database: string) {
  const submitted = yield* Queue.unbounded<ThreadId>()

  const tasks = yield* makeDelegatedTasks(database, threadCatalogLayer(database), {
    submit: ({ id, inputId }) => Effect.as(Queue.offer(submitted, id), inputId),
    resume: () => Effect.void,
    ...noCancellation,
    isRunning: () => false,
  })

  yield* Effect.forkScoped(tasks.watch)

  expect(yield* nextMaintenance).toBe(5000)

  return submitted
})

test('waits until the idle poll to discover a task committed without a notification', () =>
  run(
    Effect.gen(function* () {
      const { database, id } = yield* project
      const submitted = yield* watchIdle(database)

      yield* save(database, id, parked)

      yield* TestClock.adjust('5 seconds')

      expect(yield* Queue.take(submitted)).toBe(worker)
    }).pipe(Effect.provide(TestClock.layer())),
  ))

test('interrupts the idle wait on a task commit and retries the pending delivery on the next tick', () =>
  run(
    Effect.gen(function* () {
      const { database, id } = yield* project

      yield* Effect.gen(function* () {
        const submitted = yield* watchIdle(database)

        yield* save(database, id, parked)

        expect(yield* Queue.take(submitted)).toBe(worker)

        yield* TestClock.adjust('1 second')

        expect(yield* Queue.take(submitted)).toBe(worker)
      }).pipe(Effect.scoped, Effect.provide(threadDatabaseWorkers(database)))
    }).pipe(Effect.provide(TestClock.layer())),
  ))

test('continues the coordinator on the next tick after another process stops its worker', async () => {
  const result = await run(
    Effect.gen(function* () {
      const { database, id } = yield* savedTask(accepted)
      const resumed = yield* Queue.unbounded<ThreadId>()

      const tasks = yield* makeDelegatedTasks(database, threadCatalogLayer(database), {
        submit: () => Effect.succeed(taskInput),
        resume: (thread) => Effect.asVoid(Queue.offer(resumed, thread)),
        ...noCancellation,
        isRunning: () => false,
      })

      yield* Effect.forkScoped(tasks.watch)

      const first = yield* Queue.take(resumed)

      yield* save(database, worker, summarized)

      yield* TestClock.adjust('1 second')

      return { id, resumed: [first, yield* Queue.take(resumed)] }
    }).pipe(Effect.provide(TestClock.layer())),
  )

  expect(result.resumed).toEqual([worker, result.id])
})

test('tries a coordinator continuation again on the next tick when the first attempt changed nothing', async () => {
  const result = await run(
    Effect.gen(function* () {
      const { database, id } = yield* savedTask([...accepted, ...summarized])
      const attempts = yield* Queue.unbounded<ThreadId>()

      const tasks = yield* makeDelegatedTasks(database, threadCatalogLayer(database), {
        submit: () => Effect.succeed(taskInput),
        resume: (thread) => Effect.asVoid(Queue.offer(attempts, thread)),
        ...noCancellation,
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

const ownerlessCoordinator = (id: ThreadId) =>
  Effect.gen(function* () {
    const checking = yield* Queue.unbounded<void>()

    return {
      isRunning: (thread: ThreadId) => {
        if (thread === id) {
          Queue.offerUnsafe(checking, undefined)
        }

        return false
      },
      reconcileBeforeTick: (wake: Effect.Effect<void>) =>
        Effect.gen(function* () {
          yield* Queue.clear(checking)

          const start = Effect.andThen(wake, Queue.take(checking))

          yield* start

          yield* start
        }),
    }
  })

test('retries an ownerless worker on the next tick but not on execution wakes', async () => {
  const { id, ...attempts } = await run(
    Effect.gen(function* () {
      const { database, id } = yield* savedTask(accepted)
      const resumed = yield* Queue.unbounded<ThreadId>()
      const { isRunning, reconcileBeforeTick } = yield* ownerlessCoordinator(id)

      const tasks = yield* makeDelegatedTasks(database, threadCatalogLayer(database), {
        submit: () => Effect.succeed(taskInput),
        resume: (thread) => Effect.asVoid(Queue.offer(resumed, thread)),
        ...noCancellation,
        isRunning,
      })

      yield* Effect.forkScoped(tasks.watch)

      const first = yield* Queue.take(resumed)

      yield* TestClock.adjust('600 millis')

      yield* reconcileBeforeTick(tasks.wake)

      expect(yield* nextMaintenance).toBe(1000)

      const early = yield* Queue.clear(resumed)

      yield* TestClock.adjust('400 millis')

      const next = yield* Queue.take(resumed)

      yield* save(database, worker, summarized)

      yield* reconcileBeforeTick(tasks.wake)

      return { id, first, early, next, continued: yield* Queue.clear(resumed) }
    }).pipe(Effect.provide(TestClock.layer())),
  )

  expect(attempts).toEqual({ first: worker, early: [], next: worker, continued: [id] })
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

test('runs each worker with the settings of its task and the coordinator account only for the same provider', async () => {
  const other = Deferred.makeUnsafe<ModelRequest>()
  const same = Deferred.makeUnsafe<ModelRequest>()

  const worker = (request: ModelRequest) =>
    capture(request.model === 'stub-claude' ? other : same)(request)

  const provider = scriptedProvider(
    [
      () =>
        Stream.make(
          { _tag: 'AccountBound' as const, account: 'acct-coordinator' },
          toolCall('delegate', 'review', { task, model: 'stub-claude', thinking: 'high' }),
          toolCall('delegate', 'count', { task, model: 'stub-mini' }),
          responseEnded('ToolUse'),
        ),
      worker,
      worker,
    ],
    withOtherProvider,
  )

  const result = await run(
    Effect.gen(function* () {
      const { database, id, saved } = yield* project
      const execution = yield* serve(database, provider)

      yield* execution.submit({ id, inputId: InputId.make('measure'), text: 'Read the docs.' })

      const requests = { other: yield* Deferred.await(other), same: yield* Deferred.await(same) }

      return { ...requests, row: yield* saved(requests.other.threadId) }
    }),
  )

  expect(result.other).toMatchObject({
    model: 'stub-claude',
    thinking: 'high',
    speed: 'standard',
    account: Option.none(),
  })

  expect(result.same).toMatchObject({
    model: 'stub-mini',
    thinking: 'low',
    speed: 'standard',
    account: Option.some('acct-coordinator'),
  })

  expect(result.row).toMatchObject({ model: 'stub-claude', thinking: 'high', speed: 'standard' })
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

  expect(projectPendingCalls(result.waiting)).toMatchObject([{ toolCallId: 'summarize', task }])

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

const askFile = () =>
  Stream.make(
    toolCall('ask', 'question', { questions: [{ question: 'Which file?' }] }),
    responseEnded('ToolUse'),
  )

const message = (id: string, to: ThreadId, text: string) =>
  Stream.make(toolCall('message_worker', id, { worker: to, text }), responseEnded('ToolUse'))

const taskTags = (events: ReadonlyArray<ThreadEvent>) =>
  events.flatMap(({ _tag }) =>
    _tag === 'TaskDelegated' ||
    _tag === 'WorkerMessaged' ||
    _tag === 'TaskAsked' ||
    _tag === 'TaskFinished'
      ? [_tag]
      : [],
  )

test('gives a worker question to the coordinator and answers it with the coordinator message', async () => {
  const continued = Deferred.makeUnsafe<ModelRequest>()

  const provider: ReturnType<typeof scriptedProvider> = scriptedProvider([
    delegate,
    askFile,
    () => message('answer', provider.requestAt(1).threadId, 'The README.'),
    () => Stream.make(assistantText('The README describes a harness.'), responseEnded()),
    capture(continued),
  ])

  const result = await run(
    Effect.gen(function* () {
      const { database, id, events } = yield* project
      const execution = yield* serve(database, provider)

      yield* execution.submit({ id, inputId: InputId.make('measure'), text: 'Read the docs.' })

      const last = yield* Deferred.await(continued)

      return {
        id,
        last,
        coordinator: yield* events(id),
        worker: yield* events(provider.requestAt(1).threadId),
      }
    }),
  )

  const asking = provider.requestAt(1)
  const relayed = provider.requestAt(2)
  const answered = provider.requestAt(3)

  expect(relayed.threadId).toBe(result.id)

  expect(taskResult(relayed)).toEqual({
    _tag: 'ToolResult',
    toolCallId,
    outcome: { _tag: 'Completed', content: `Worker ${asking.threadId} asks:\n\nWhich file?` },
  })

  expect(answered).toMatchObject({ threadId: asking.threadId, runId: asking.runId })

  expect(taskResult(answered)).toEqual({
    _tag: 'ToolResult',
    toolCallId: question,
    outcome: { _tag: 'Completed', content: 'The README.' },
  })

  expect(result.worker).toContainEqual(
    expect.objectContaining({ _tag: 'QuestionAnswered', inputId: 'message:answer' }),
  )

  expect(taskResult(result.last)).toEqual({
    _tag: 'ToolResult',
    toolCallId: ToolCallId.make('answer'),
    outcome: {
      _tag: 'Completed',
      content: `Worker ${asking.threadId} finished:\n\nThe README describes a harness.`,
    },
  })

  expect(taskTags(result.coordinator)).toEqual([
    'TaskDelegated',
    'TaskAsked',
    'WorkerMessaged',
    'TaskFinished',
  ])
})

test('gives a finished worker a new task through a coordinator message', async () => {
  const continued = Deferred.makeUnsafe<ModelRequest>()

  const provider: ReturnType<typeof scriptedProvider> = scriptedProvider([
    delegate,
    () => Stream.make(assistantText('A long summary.'), responseEnded()),
    () => message('shorten', provider.requestAt(1).threadId, 'Shorten it.'),
    () => Stream.make(assistantText('A short summary.'), responseEnded()),
    capture(continued),
  ])

  const result = await run(
    Effect.gen(function* () {
      const { database, id, events } = yield* project
      const execution = yield* serve(database, provider)

      yield* execution.submit({ id, inputId: InputId.make('measure'), text: 'Read the docs.' })

      const last = yield* Deferred.await(continued)

      return { last, coordinator: yield* events(id) }
    }),
  )

  const first = provider.requestAt(1)
  const second = provider.requestAt(3)

  expect(second.threadId).toBe(first.threadId)
  expect(second.runId).not.toBe(first.runId)

  expect(second.messages).toMatchObject([
    { _tag: 'UserMessage', text: task },
    { _tag: 'ModelResponse' },
    { _tag: 'UserMessage', text: 'Shorten it.' },
  ])

  expect(taskResult(result.last)).toEqual({
    _tag: 'ToolResult',
    toolCallId: ToolCallId.make('shorten'),
    outcome: {
      _tag: 'Completed',
      content: `Worker ${first.threadId} finished:\n\nA short summary.`,
    },
  })

  expect(taskTags(result.coordinator)).toEqual([
    'TaskDelegated',
    'TaskFinished',
    'TaskDelegated',
    'TaskFinished',
  ])
})

test('gives the question of a saved worker to its coordinator when the server starts', async () => {
  const continued = Deferred.makeUnsafe<ModelRequest>()
  const provider = scriptedProvider([capture(continued)])

  const last = await run(
    Effect.gen(function* () {
      const { database } = yield* savedTask(asked)

      yield* serve(database, provider)

      return yield* Deferred.await(continued)
    }),
  )

  expect(last.runId).toBe(runId)

  expect(taskResult(last)).toEqual({
    _tag: 'ToolResult',
    toolCallId,
    outcome: { _tag: 'Completed', content: 'Worker saved-worker asks:\n\nWhich file?' },
  })
})

test('rejects client input for a worker thread and saves nothing', async () => {
  const provider = scriptedProvider([])

  const result = await run(
    Effect.gen(function* () {
      const { database, events } = yield* savedTask([...accepted, ...summarized], [])
      const execution = yield* serve(database, provider)

      const rejection = yield* execution
        .submit({ id: worker, inputId: InputId.make('direct'), text: 'Do more.' })
        .pipe(Effect.flip)

      return { rejection, worker: yield* events(worker) }
    }),
  )

  expect(result.rejection).toMatchObject({ _tag: 'WorkspaceError', reason: 'WorkerThread' })
  expect(result.worker).toHaveLength(accepted.length + summarized.length)
})

test('rejects a client settings change for a worker thread and keeps its settings', async () => {
  const result = await run(
    Effect.gen(function* () {
      const { database, saved } = yield* savedTask([...accepted, ...summarized], [])
      const execution = yield* serve(database, scriptedProvider([]))

      const unchanged = yield* execution.updateSettings({ id: worker }).pipe(Effect.exit)

      const rejection = yield* execution
        .updateSettings({ id: worker, speed: 'fast' })
        .pipe(Effect.flip)

      return { unchanged, rejection, row: yield* saved(worker) }
    }),
  )

  expect(Exit.isSuccess(result.unchanged)).toBe(true)
  expect(result.rejection).toMatchObject({ _tag: 'WorkspaceError', reason: 'WorkerThread' })
  expect(result.row.speed).toBe('standard')
})

const pausedWorker: ReadonlyArray<ThreadEventData> = [
  ...accepted,
  {
    _tag: 'RunPaused',
    runId: workerRun,
    reason: 'ProviderFailed',
    message: 'The provider failed.',
  },
]

test('releases the worker lock when a pause returns a failure to the coordinator', async () => {
  const continued = Deferred.makeUnsafe<ModelRequest>()

  const provider = scriptedProvider([
    () => Stream.fail(new ProviderError({ reason: 'InvalidRequest', message: 'Rejected.' })),
    capture(continued),
  ])

  const last = await run(
    Effect.gen(function* () {
      const { database, events } = yield* savedTask(accepted)
      const execution = yield* serve(database, provider)

      yield* Deferred.await(continued)

      yield* Stream.runDrain(execution.follow({ id: worker, after: 0, resume: false }))

      return (yield* withThreadLock(database, worker, events(worker))).at(-1)
    }),
  )

  expect(last).toMatchObject({ _tag: 'RunPaused', runId: workerRun, reason: 'InvalidRequest' })
})

test('does not continue a paused worker run for a client that follows the worker', async () => {
  const provider = scriptedProvider([
    () => Stream.make(assistantText('Recovered summary.'), responseEnded()),
  ])

  const followed = await run(
    Effect.gen(function* () {
      const { database } = yield* savedTask(pausedWorker, [])
      const execution = yield* serve(database, provider)

      return yield* Stream.runCollect(execution.follow({ id: worker, after: 0, resume: true }))
    }),
  )

  expect(followed.at(-1)).toMatchObject({ event: { _tag: 'RunPaused', runId: workerRun } })
  expect(provider.requests).toEqual([])
})

const cancelledCoordinator: ReadonlyArray<ThreadEventData> = [
  ...parked,
  { _tag: 'TaskFinished', runId, toolCallId },
  { _tag: 'ToolCallFinished', runId, toolCallId, outcome: { _tag: 'Cancelled' } },
  { _tag: 'RunCancelled', runId },
]

const saturateOnCommit = Effect.fnUntraced(function* (database: string, id: ThreadId) {
  const storage = yield* serverDatabase(database)

  if (!storage) {
    return yield* Effect.die('Missing database workers')
  }

  const start = yield* FiberSet.makeRuntime()
  const hold = storage.reader.reserve.pipe(Effect.andThen(Effect.never), Effect.scoped)

  yield* storage.subscribeHistory(id, () => {
    for (let i = 0; i < 66; i++) {
      start(hold)
    }
  })

  return Effect.flip(storage.reader.reserve)
})

const cancellationFor = (
  database: string,
  owner: (id: ThreadId) => Omit<RunOwner, 'steer'> | undefined,
) =>
  Effect.map(FileSystem.FileSystem, (fs) =>
    makeThreadCancellation({
      database,
      fs,
      owner,
      pausedInbox: () => undefined,
      isRunning: () => false,
      ownershipChanged: () => undefined,
    }),
  )

const cancellationOwners: ReadonlyArray<
  readonly [
    string,
    (loop: AgentLoop['Service'], id: ThreadId) => Omit<RunOwner, 'steer'> | undefined,
  ]
> = [
  ['saved', () => undefined],
  [
    'owned',
    (loop, id) => ({
      cancel: (run) => loop.cancel(id, run),
      cancelInput: (input) => loop.cancelInput(id, input),
      withdrawInput: (input) => loop.withdrawInput(id, input),
    }),
  ],
]

test.each(cancellationOwners)(
  'returns a committed %s coordinator stop and retries its worker when history admission fills',
  (_kind, owner) =>
    run(
      Effect.gen(function* () {
        const { database, id, events } = yield* savedTask(pausedWorker)

        yield* Effect.gen(function* () {
          const loop = yield* AgentLoop
          const cancellation = yield* cancellationFor(database, (thread) => owner(loop, thread))

          const tasks = yield* makeDelegatedTasks(database, threadCatalogLayer(database), {
            submit: () => Effect.succeed(taskInput),
            resume: () => Effect.void,
            cancel: cancellation.cancelRun,
            cancelInput: cancellation.cancelInput,
            withdrawInput: cancellation.withdrawInput,
            isRunning: () => false,
          })

          yield* Effect.gen(function* () {
            const rejected = yield* saturateOnCommit(database, id)

            yield* tasks.cancel(id, runId)

            expect((yield* rejected).reason._tag).toBe('LockTimeoutError')
          }).pipe(Effect.scoped)

          expect((yield* events(id)).at(-1)).toMatchObject({ _tag: 'RunCancelled', runId })
          expect((yield* events(worker)).at(-1)).toMatchObject({ _tag: 'RunPaused' })

          yield* Effect.forkScoped(tasks.watch)

          yield* nextMaintenance

          expect((yield* events(worker)).at(-1)).toMatchObject({
            _tag: 'RunCancelled',
            runId: workerRun,
          })
        }).pipe(
          Effect.scoped,
          Effect.provide(loopLayer(scriptedProvider([]).layer, [], database)),
          Effect.provide(threadDatabaseWorkers(database)),
        )
      }).pipe(Effect.provide(TestClock.layer())),
    ),
)

test('waits for a busy worker stop to succeed before going idle with no open tasks', () =>
  run(
    Effect.gen(function* () {
      const { database } = yield* savedTask(accepted.slice(0, 1), cancelledCoordinator)
      const withdrawn = yield* Deferred.make<InputId>()
      let busy = true

      const tasks = yield* makeDelegatedTasks(database, threadCatalogLayer(database), {
        ...noCancellation,
        submit: () => Effect.succeed(taskInput),
        resume: () => Effect.void,
        isRunning: () => false,
        withdrawInput: (_, input) =>
          busy
            ? Effect.fail(new WorkspaceError({ reason: 'Busy' }))
            : Effect.asVoid(Deferred.succeed(withdrawn, input)),
      })

      yield* Effect.forkScoped(tasks.watch)

      expect(yield* nextMaintenance).toBe(1000)

      busy = false

      yield* TestClock.adjust('1 second')

      expect(yield* Deferred.await(withdrawn)).toBe(taskInput)

      expect(yield* nextMaintenance).toBe(6000)
    }).pipe(Effect.provide(TestClock.layer())),
  ))

const busyWorker = ThreadId.make('busy-worker')

const createCoordinator = (database: string, cwd: string) =>
  Effect.flatMap(ThreadCatalog, ({ create }) =>
    create({ cwd, systemPrompt: '', model: 'stub', thinking: 'low', speed: 'standard' }),
  ).pipe(Effect.provide(threadCatalogLayer(database)))

const unstoppedWorkers: ReadonlyArray<readonly [ThreadId, ReadonlyArray<ThreadEventData>]> = [
  [busyWorker, accepted.slice(0, 1)],
  [ThreadId.make('paused-worker'), pausedWorker],
  [ThreadId.make('queued-worker'), accepted.slice(0, 1)],
  [ThreadId.make('running-worker'), accepted],
  [ThreadId.make('waiting-worker'), asked],
]

test('stops at server start each worker run and queued input that no open task of its coordinator holds', async () => {
  const result = await run(
    Effect.gen(function* () {
      const { database, cwd, id } = yield* savedTask(asked)
      const catalog = threadCatalogLayer(database)

      const stopped = yield* createCoordinator(database, cwd)

      yield* save(database, stopped, cancelledCoordinator)

      yield* Effect.forEach(unstoppedWorkers, ([thread, history]) =>
        Effect.flatMap(ThreadCatalog, ({ prepareWorker }) => prepareWorker(thread, stopped)).pipe(
          Effect.provide(catalog),
          Effect.andThen(save(database, thread, history)),
        ),
      )

      const resumed = yield* Queue.unbounded<ThreadId>()
      const cancelled = yield* Queue.unbounded<readonly [ThreadId, RunId]>()
      const withdrawn = yield* Queue.unbounded<readonly [ThreadId, InputId]>()
      let busy = true

      const tasks = yield* makeDelegatedTasks(database, catalog, {
        submit: () => Effect.succeed(taskInput),
        resume: (thread) => Effect.asVoid(Queue.offer(resumed, thread)),
        cancel: (thread, run) => Effect.as(Queue.offer(cancelled, [thread, run]), Option.none()),
        cancelInput: () => Effect.succeedNone,
        withdrawInput: (thread, input) =>
          thread === busyWorker && busy
            ? Effect.fail(new WorkspaceError({ reason: 'Busy' }))
            : Effect.asVoid(Queue.offer(withdrawn, [thread, input])),
        isRunning: () => false,
      })

      yield* Effect.forkScoped(tasks.watch)

      const startup = {
        id,
        resumed: yield* Queue.take(resumed),
        cancelled: yield* Queue.takeAll(cancelled),
        withdrawn: yield* Queue.clear(withdrawn),
      }

      busy = false

      yield* TestClock.adjust('1 second')

      yield* Queue.take(resumed)

      return { ...startup, retried: yield* Queue.clear(withdrawn) }
    }).pipe(Effect.provide(TestClock.layer())),
  )

  expect(result.resumed).toBe(result.id)
  expect(result.withdrawn).toEqual([[ThreadId.make('queued-worker'), taskInput]])
  expect(result.retried).toEqual([[busyWorker, taskInput]])

  expect(result.cancelled).toEqual([
    [ThreadId.make('running-worker'), workerRun],
    [ThreadId.make('waiting-worker'), workerRun],
  ])
})

const answer = ToolCallId.make('answer')
const messageResponse = ResponseId.make('message-response')

const committedQuestion: ReadonlyArray<ThreadEventData> = [
  {
    _tag: 'TaskAsked',
    runId,
    toolCallId,
    questions: [{ question: 'Which file?', field: 'ShortText', options: [] }],
  },
  {
    _tag: 'ToolCallFinished',
    runId,
    toolCallId,
    outcome: { _tag: 'Completed', content: 'Worker saved-worker asks:\n\nWhich file?' },
  },
]

const messaged: ReadonlyArray<ThreadEventData> = [
  ...parked,
  ...committedQuestion,
  {
    _tag: 'ItemCompleted',
    runId,
    responseId: messageResponse,
    item: {
      _tag: 'ToolCall',
      name: 'message_worker',
      toolCallId: answer,
      arguments: { worker, text: 'The README.' },
    },
  },
  {
    _tag: 'ResponseEnded',
    runId,
    responseId: messageResponse,
    model: 'stub',
    usage,
    promptCharacters: 411,
  },
  { _tag: 'WorkerMessaged', runId, toolCallId: answer, worker, text: 'The README.' },
]

test('shows a worker question and the pending message that answers it', () => {
  const history = messaged.map((event, index): ThreadEvent => ({
    ...event,
    sequence: index + 1,
    recordedAt: (index + 1) * 100,
  }))

  expect(projectWork(history).timeline.at(-1)).toMatchObject({
    _tag: 'Work',
    open: true,
    steps: [
      { _tag: 'Tool', kind: 'Task', name: 'delegate', target: task, status: 'Completed' },
      { _tag: 'WorkerQuestion', text: 'Which file?' },
      {
        _tag: 'Tool',
        kind: 'WorkerMessage',
        name: 'message_worker',
        target: 'The README.',
        status: 'Running',
        startedAt: 1000,
        finishedAt: null,
      },
    ],
  })
})

const answeredByMessage: ReadonlyArray<ThreadEventData> = [
  ...asked,
  {
    _tag: 'QuestionAnswered',
    runId: workerRun,
    toolCallId: question,
    inputId: InputId.make('message:answer'),
    text: 'The README.',
  },
  {
    _tag: 'ToolCallFinished',
    runId: workerRun,
    toolCallId: question,
    outcome: { _tag: 'Completed', content: 'The README.' },
  },
]

const savedMessages: ReadonlyArray<
  readonly [name: string, history: ReadonlyArray<ThreadEventData>]
> = [
  ['before the worker took it', asked],
  ['after the worker took it', answeredByMessage],
]

test.each(savedMessages)(
  'delivers a saved coordinator message once when the server stopped %s',
  async (_name, history) => {
    const continued = Deferred.makeUnsafe<ModelRequest>()

    const provider = scriptedProvider([
      () => Stream.make(assistantText('Recovered summary.'), responseEnded()),
      capture(continued),
    ])

    const result = await run(
      Effect.gen(function* () {
        const { database, events } = yield* savedTask(history, messaged)

        yield* serve(database, provider)

        return { last: yield* Deferred.await(continued), worker: yield* events(worker) }
      }),
    )

    expect(provider.requestAt(0)).toMatchObject({ threadId: worker, runId: workerRun })

    expect(taskResult(provider.requestAt(0))).toEqual({
      _tag: 'ToolResult',
      toolCallId: question,
      outcome: { _tag: 'Completed', content: 'The README.' },
    })

    expect(result.worker.filter(({ _tag }) => _tag === 'QuestionAnswered')).toMatchObject([
      { inputId: 'message:answer', text: 'The README.' },
    ])

    expect(taskResult(result.last)).toEqual({
      _tag: 'ToolResult',
      toolCallId: answer,
      outcome: {
        _tag: 'Completed',
        content: 'Worker saved-worker finished:\n\nRecovered summary.',
      },
    })
  },
)

test('does not restart a cancelled worker to deliver an answer to its closed question', async () => {
  const continued = Deferred.makeUnsafe<ModelRequest>()
  const provider = scriptedProvider([capture(continued)])

  const result = await run(
    Effect.gen(function* () {
      const { database, id, events } = yield* savedTask(
        [
          ...asked,
          {
            _tag: 'ToolCallFinished',
            runId: workerRun,
            toolCallId: question,
            outcome: { _tag: 'Cancelled' },
          },
          { _tag: 'RunCancelled', runId: workerRun },
        ],
        messaged,
      )

      yield* serve(database, provider)

      return { id, request: yield* Deferred.await(continued), history: yield* events(worker) }
    }),
  )

  expect(result.request.threadId).toBe(result.id)
  expect(result.history.at(-1)).toMatchObject({ _tag: 'RunCancelled' })

  expect(taskResult(result.request)).toEqual({
    _tag: 'ToolResult',
    toolCallId: answer,
    outcome: { _tag: 'Failed', message: 'Worker saved-worker is no longer waiting for an answer.' },
  })
})

const followUp = {
  _tag: 'InputQueued',
  inputId: InputId.make('follow-up'),
  text: 'Read the tests too.',
  delivery: 'Interrupt',
  attachments: [],
  mentions: [],
} as const

test('a busy delivery waits for the next tick even when more coordinator input arrives', async () => {
  const result = await run(
    Effect.gen(function* () {
      const { database, id } = yield* savedTask(asked, messaged)
      const submitted = yield* Queue.unbounded<InputId>()
      const { isRunning, reconcileBeforeTick } = yield* ownerlessCoordinator(id)
      let busy = false

      const tasks = yield* makeDelegatedTasks(database, threadCatalogLayer(database), {
        submit: ({ inputId }) =>
          Queue.offer(submitted, inputId).pipe(
            Effect.andThen(
              Effect.suspend(() => {
                busy = !busy

                return busy
                  ? Effect.fail(new WorkspaceError({ reason: 'Busy' }))
                  : Effect.succeed(inputId)
              }),
            ),
          ),
        resume: () => Effect.void,
        ...noCancellation,
        isRunning,
      })

      yield* Effect.forkScoped(tasks.watch)

      const first = yield* Queue.take(submitted)

      yield* save(database, id, [followUp])

      yield* reconcileBeforeTick(tasks.wake)

      const early = yield* Queue.clear(submitted)

      yield* TestClock.adjust('1 second')

      return { first, early, next: yield* Queue.take(submitted) }
    }).pipe(Effect.provide(TestClock.layer())),
  )

  expect(result).toEqual({
    first: InputId.make('message:answer'),
    early: [],
    next: InputId.make('message:answer'),
  })
})

test('cancels a worker that waits for an answer when its running coordinator is cancelled', async () => {
  const entered = Deferred.makeUnsafe<void>()
  const provider = scriptedProvider([delegate, askFile, () => hold(entered)])

  const result = await run(
    Effect.gen(function* () {
      const { database, id, events } = yield* project
      const execution = yield* serve(database, provider)

      yield* execution.submit({ id, inputId: InputId.make('measure'), text: 'Read the docs.' })

      yield* Deferred.await(entered)

      yield* execution.cancel(id, provider.requestAt(0).runId)

      return {
        coordinator: yield* events(id),
        worker: yield* events(provider.requestAt(1).threadId),
      }
    }),
  )

  expect(taskTags(result.coordinator)).toEqual(['TaskDelegated', 'TaskAsked', 'TaskFinished'])

  expect(result.worker.at(-1)).toMatchObject({
    _tag: 'RunCancelled',
    runId: provider.requestAt(1).runId,
  })
})

test('answers a saved worker question on restart while a sibling is still running', async () => {
  const sibling = ThreadId.make('reviewer')
  const review = ToolCallId.make('review')
  const reviewRun = RunId.make('review-run')
  const reviewTask = 'Review the docs.'
  const reviewing = Deferred.makeUnsafe<void>()
  const interrupted = Deferred.makeUnsafe<void>()
  const answered = Deferred.makeUnsafe<void>()

  const resume = ({ threadId }: ModelRequest) =>
    threadId === sibling
      ? hold(reviewing).pipe(Stream.ensuring(signal(interrupted)))
      : Stream.unwrap(
          Deferred.await(reviewing).pipe(Effect.as(message('answer', worker, 'The README.'))),
        )

  const provider = scriptedProvider([resume, resume, () => hold(answered)])

  const result = await run(
    Effect.gen(function* () {
      const { database, id, events, saveWorker } = yield* savedTask(asked, [
        ...parked.slice(0, 3),
        {
          _tag: 'ItemCompleted',
          runId,
          responseId,
          item: {
            _tag: 'ToolCall',
            name: 'delegate',
            toolCallId: review,
            arguments: { task: reviewTask },
          },
        },
        ...parked.slice(3),
        { _tag: 'TaskDelegated', runId, toolCallId: review, worker: sibling, task: reviewTask },
        ...committedQuestion,
      ])

      yield* saveWorker(sibling, acceptedTask(InputId.make('task:review'), reviewRun, reviewTask))

      yield* serve(database, provider)

      yield* Deferred.await(answered)

      return {
        id,
        coordinator: yield* events(id),
        worker: yield* events(worker),
        sibling: yield* events(sibling),
        interrupted: yield* Deferred.isDone(interrupted),
      }
    }),
  )

  const resumed = provider.requests.find(({ threadId }) => threadId === result.id)
  const continued = provider.requestAt(2)

  expect(resumed?.runId).toBe(runId)

  expect(resumed?.messages).toContainEqual({
    _tag: 'ToolResult',
    toolCallId,
    outcome: { _tag: 'Completed', content: 'Worker saved-worker asks:\n\nWhich file?' },
  })

  expect(provider.requests.find(({ threadId }) => threadId === sibling)?.runId).toBe(reviewRun)
  expect(result.interrupted).toBe(false)
  expect(result.sibling.filter(({ _tag }) => _tag === 'InputQueued')).toHaveLength(1)

  expect(result.coordinator.filter(({ _tag }) => _tag === 'ToolCallFinished')).toEqual([
    expect.objectContaining({ toolCallId }),
  ])

  expect(continued).toMatchObject({ threadId: worker, runId: workerRun })

  expect(taskResult(continued)).toEqual({
    _tag: 'ToolResult',
    toolCallId: question,
    outcome: { _tag: 'Completed', content: 'The README.' },
  })

  expect(result.worker.filter(({ _tag }) => _tag === 'QuestionAnswered')).toEqual([
    expect.objectContaining({ inputId: 'message:answer', text: 'The README.' }),
  ])
})

const pausedAfterQuestion: ReadonlyArray<ThreadEventData> = [
  ...parked,
  ...committedQuestion,
  { _tag: 'RunPaused', runId, reason: 'ProviderFailed', message: 'The provider failed.' },
]

test('cancelling a queued input on a recovered coordinator also stops its waiting worker', async () => {
  const result = await run(
    Effect.gen(function* () {
      const { database, id, events } = yield* savedTask(asked, [...pausedAfterQuestion, followUp])
      const execution = yield* serve(database, scriptedProvider([]))

      yield* execution.cancel(id, RunId.make('earlier'))

      const before = yield* events(worker)

      yield* execution.cancelInput(id, followUp.inputId)

      return { before, coordinator: yield* events(id), worker: yield* events(worker) }
    }),
  )

  expect(result.before.at(-1)).toMatchObject({ _tag: 'QuestionAsked', runId: workerRun })

  expect(result.coordinator.slice(-3)).toMatchObject([
    { _tag: 'InputAccepted', runId, inputId: followUp.inputId },
    { _tag: 'TaskFinished', runId, toolCallId },
    { _tag: 'RunCancelled', runId },
  ])

  expect(result.worker.at(-1)).toMatchObject({ _tag: 'RunCancelled', runId: workerRun })
})

test('stops a worker that accepts the task just before cancellation withdraws its input', async () => {
  const history = await run(
    Effect.gen(function* () {
      const { database, id, events } = yield* savedTask(accepted.slice(0, 1))

      const cancellation = yield* cancellationFor(database, () => undefined)

      const tasks = yield* makeDelegatedTasks(database, threadCatalogLayer(database), {
        submit: () => Effect.succeed(taskInput),
        resume: () => Effect.void,
        cancel: cancellation.cancelRun,
        cancelInput: cancellation.cancelInput,
        withdrawInput: (thread, inputId) =>
          save(database, thread, [{ _tag: 'InputAccepted', inputId, runId: workerRun }]).pipe(
            Effect.orDie,
            Effect.andThen(cancellation.withdrawInput(thread, inputId)),
          ),
        isRunning: () => false,
      })

      yield* tasks.cancel(id, runId)

      return yield* events(worker)
    }),
  )

  expect(history).toMatchObject([
    { _tag: 'InputQueued', inputId: taskInput },
    { _tag: 'InputAccepted', inputId: taskInput, runId: workerRun },
    { _tag: 'RunCancelled', runId: workerRun },
  ])
})

test('cancels a worker that waits for an answer when its coordinator run ends without one', async () => {
  const provider = scriptedProvider([
    () => Stream.make(assistantText('The worker needs a file.'), responseEnded()),
  ])

  const result = await run(
    Effect.gen(function* () {
      const { database, id, events } = yield* savedTask(asked, pausedAfterQuestion)
      const execution = yield* serve(database, provider)
      const changes = yield* execution.changes.subscribe(worker)

      yield* execution.submit({ id, inputId: InputId.make('continue'), text: 'Continue.' })

      const stopped = yield* changes.take.pipe(
        Effect.andThen(events(worker)),
        Effect.repeat({ until: (saved) => saved.at(-1)?._tag === 'RunCancelled' }),
      )

      return { coordinator: yield* events(id), worker: stopped }
    }),
  )

  expect(provider.requestAt(0).runId).toBe(runId)

  expect(result.coordinator.slice(-2)).toMatchObject([
    { _tag: 'TaskFinished', toolCallId },
    { _tag: 'RunEnded', runId },
  ])

  expect(result.worker.at(-1)).toMatchObject({ _tag: 'RunCancelled', runId: workerRun })
})

const answeredByClient: ReadonlyArray<ThreadEventData> = [
  ...asked,
  {
    _tag: 'QuestionAnswered',
    runId: workerRun,
    toolCallId: question,
    inputId: InputId.make('direct'),
    text: 'The README.',
  },
  {
    _tag: 'ToolCallFinished',
    runId: workerRun,
    toolCallId: question,
    outcome: { _tag: 'Completed', content: 'The README.' },
  },
  ...summarized,
]

test('returns the result of a saved worker whose question a client already answered', async () => {
  const continued = Deferred.makeUnsafe<ModelRequest>()
  const provider = scriptedProvider([capture(continued)])

  const last = await run(
    Effect.gen(function* () {
      const { database } = yield* savedTask(answeredByClient)

      yield* serve(database, provider)

      return yield* Deferred.await(continued)
    }),
  )

  expect(taskResult(last)).toEqual({
    _tag: 'ToolResult',
    toolCallId,
    outcome: { _tag: 'Completed', content: 'Worker saved-worker finished:\n\nSaved summary.' },
  })
})

test('continues a coordinator whose last worker reply was saved before the history was compacted', async () => {
  const continued = Deferred.makeUnsafe<ModelRequest>()
  const provider = scriptedProvider([capture(continued)])

  const last = await run(
    Effect.gen(function* () {
      const { database, id } = yield* project

      yield* save(database, id, [
        ...pausedAfterQuestion.slice(0, -1),
        {
          _tag: 'HistoryCompacted',
          runId,
          reason: 'Trigger',
          firstKept: 1,
          summary: 'The user asked for a summary.',
          excerpts: [],
          dropped: 0,
        },
      ])

      yield* serve(database, provider)

      return yield* Deferred.await(continued)
    }),
  )

  expect(last.runId).toBe(runId)

  expect(taskResult(last)).toMatchObject({
    toolCallId,
    outcome: { _tag: 'Completed', content: 'Worker saved-worker asks:\n\nWhich file?' },
  })
})

const nextRun = RunId.make('next-run')
const again = ToolCallId.make('again')

const reassigned: ReadonlyArray<ThreadEventData> = [
  ...cancelledCoordinator,
  {
    _tag: 'InputQueued',
    attachments: [],
    mentions: [],
    inputId: InputId.make('retry'),
    text: 'Try again.',
    delivery: 'Interrupt',
  },
  { _tag: 'InputAccepted', runId: nextRun, inputId: InputId.make('retry') },
  {
    _tag: 'ItemCompleted',
    runId: nextRun,
    responseId: messageResponse,
    item: {
      _tag: 'ToolCall',
      name: 'message_worker',
      toolCallId: again,
      arguments: { worker, text: 'Shorten it.' },
    },
  },
  {
    _tag: 'ResponseEnded',
    runId: nextRun,
    responseId: messageResponse,
    model: 'stub',
    usage,
    promptCharacters: 411,
  },
  {
    _tag: 'TaskDelegated',
    runId: nextRun,
    toolCallId: again,
    worker,
    task: 'Shorten it.',
    account: 'acct-next',
  },
]

test('replaying an old cancellation preserves a later task failure on the same worker', async () => {
  const last = await run(
    Effect.gen(function* () {
      const inputId = InputId.make('task:again')

      const { database, id, events } = yield* savedTask(
        [
          { ...followUp, inputId, text: 'Shorten it.' },
          { _tag: 'InputAccepted', runId: workerRun, inputId },
          { _tag: 'RunPaused', runId: workerRun, reason: 'ProviderFailed', message: 'Failed.' },
        ],
        [
          ...reassigned,
          { _tag: 'TaskFinished', runId: nextRun, toolCallId: again },
          {
            _tag: 'ToolCallFinished',
            runId: nextRun,
            toolCallId: again,
            outcome: { _tag: 'Failed', message: 'Failed.' },
          },
          { _tag: 'RunEnded', runId: nextRun },
        ],
      )

      const execution = yield* serve(database, scriptedProvider([]))

      yield* execution.cancelInput(id, InputId.make('measure'))

      yield* execution.cancel(id, runId)

      return (yield* events(worker)).at(-1)
    }),
  )

  expect(last).toMatchObject({ _tag: 'RunPaused', runId: workerRun })
})

const firstAccount: ThreadEventData = {
  _tag: 'ProviderAccountBound',
  runId: workerRun,
  account: 'acct-first',
}

const closedTaskRuns: ReadonlyArray<
  readonly [name: string, history: ReadonlyArray<ThreadEventData>]
> = [
  ['waits for an answer', [firstAccount, ...asked]],
  ['is paused', [firstAccount, ...pausedWorker]],
]

test.each(closedTaskRuns)(
  'starts a new worker run for a new task when the run of a closed task %s',
  async (_name, history) => {
    const requested = Deferred.makeUnsafe<ModelRequest>()
    const provider = scriptedProvider([capture(requested)])

    const result = await run(
      Effect.gen(function* () {
        const { database, events } = yield* savedTask(history, reassigned)

        yield* serve(database, provider)

        const request = yield* Deferred.await(requested)

        return { request, worker: yield* events(worker) }
      }),
    )

    expect(result.request.threadId).toBe(worker)
    expect(result.request.runId).not.toBe(workerRun)
    expect(result.request.account).toEqual(Option.some('acct-next'))

    expect(result.request.messages.at(-1)).toMatchObject({
      _tag: 'UserMessage',
      text: 'Shorten it.',
    })

    expect(result.worker).toContainEqual(
      expect.objectContaining({ _tag: 'RunCancelled', runId: workerRun }),
    )
  },
)

test('keeps the model settings of a known worker when its coordinator changes them', async () => {
  const requested = Deferred.makeUnsafe<ModelRequest>()
  const provider = scriptedProvider([capture(requested)])

  const request = await run(
    Effect.gen(function* () {
      const { database, id } = yield* project

      yield* Effect.flatMap(ThreadCatalog, ({ prepareWorker, updateSettings }) =>
        prepareWorker(worker, id).pipe(
          Effect.andThen(updateSettings(id, { model: 'stub', thinking: 'low', speed: 'fast' })),
        ),
      ).pipe(Effect.provide(threadCatalogLayer(database)))

      yield* save(database, id, parked)

      yield* serve(database, provider)

      return yield* Deferred.await(requested)
    }),
  )

  expect(request).toMatchObject({ threadId: worker, speed: 'standard' })
})

test('binds no coordinator account to a known worker whose saved model has another provider', async () => {
  const requested = Deferred.makeUnsafe<ModelRequest>()
  const provider = scriptedProvider([capture(requested)], withOtherProvider)

  const result = await run(
    Effect.gen(function* () {
      const { database, id, events } = yield* project

      yield* Effect.flatMap(ThreadCatalog, ({ prepareWorker, updateSettings }) =>
        updateSettings(id, { model: 'stub-claude', thinking: 'low', speed: 'standard' }).pipe(
          Effect.andThen(prepareWorker(worker, id)),
          Effect.andThen(updateSettings(id, { model: 'stub', thinking: 'low', speed: 'standard' })),
        ),
      ).pipe(Effect.provide(threadCatalogLayer(database)))

      yield* save(
        database,
        id,
        parked.map((event) =>
          event._tag === 'TaskDelegated' ? { ...event, account: 'acct-coordinator' } : event,
        ),
      )

      yield* serve(database, provider)

      const request = yield* Deferred.await(requested)

      return { request, history: yield* events(worker) }
    }),
  )

  expect(result.request).toMatchObject({
    threadId: worker,
    model: 'stub-claude',
    account: Option.none(),
  })

  expect(result.history).not.toContainEqual(
    expect.objectContaining({ _tag: 'ProviderAccountBound' }),
  )
})

test('cancels the worker and its pending message when the coordinator run is cancelled', async () => {
  const entered = Deferred.makeUnsafe<void>()

  const provider: ReturnType<typeof scriptedProvider> = scriptedProvider([
    delegate,
    askFile,
    () => message('answer', provider.requestAt(1).threadId, 'The README.'),
    () => hold(entered),
  ])

  const result = await run(
    Effect.gen(function* () {
      const { database, id, events } = yield* project
      const execution = yield* serve(database, provider)

      yield* execution.submit({ id, inputId: InputId.make('measure'), text: 'Read the docs.' })

      yield* Deferred.await(entered)

      yield* execution.cancel(id, provider.requestAt(0).runId)

      return {
        coordinator: yield* events(id),
        worker: yield* events(provider.requestAt(1).threadId),
      }
    }),
  )

  expect(result.coordinator.slice(-3)).toMatchObject([
    { _tag: 'TaskFinished', toolCallId },
    { _tag: 'ToolCallFinished', toolCallId: answer, outcome: { _tag: 'Cancelled' } },
    { _tag: 'RunCancelled', runId: provider.requestAt(0).runId },
  ])

  expect(result.worker.at(-1)).toMatchObject({
    _tag: 'RunCancelled',
    runId: provider.requestAt(1).runId,
  })
})

test('binds a continued worker run to the account of its task when the server stopped before the binding', async () => {
  const requested = Deferred.makeUnsafe<ModelRequest>()
  const provider = scriptedProvider([capture(requested)])

  const request = await run(
    Effect.gen(function* () {
      const { database } = yield* savedTask([
        {
          _tag: 'InputQueued',
          attachments: [],
          mentions: [],
          inputId: taskInput,
          text: task,
          delivery: 'Interrupt',
          account: 'acct-task',
        },
        { _tag: 'InputAccepted', runId: workerRun, inputId: taskInput },
      ])

      yield* serve(database, provider)

      return yield* Deferred.await(requested)
    }),
  )

  expect(request).toMatchObject({ threadId: worker, runId: workerRun })
  expect(request.account).toEqual(Option.some('acct-task'))
})

test('continues a worker call again when the owner of its worker run exits without an event', async () => {
  const attempts = await run(
    Effect.gen(function* () {
      const { database } = yield* savedTask(accepted)
      const resumed = yield* Queue.unbounded<ThreadId>()
      const observed = yield* Queue.unbounded<void>()
      let owned = true

      const tasks = yield* makeDelegatedTasks(database, threadCatalogLayer(database), {
        submit: () => Effect.succeed(taskInput),
        resume: (thread) => Effect.asVoid(Queue.offer(resumed, thread)),
        ...noCancellation,
        isRunning: (thread) => {
          if (thread !== worker) {
            return false
          }

          Queue.offerUnsafe(observed, undefined)

          return owned
        },
      })

      yield* Effect.forkScoped(tasks.watch)

      yield* Queue.take(observed)

      const before = yield* Queue.clear(resumed)

      owned = false

      yield* TestClock.adjust('1 second')

      return [before, yield* Queue.take(resumed)]
    }).pipe(Effect.provide(TestClock.layer())),
  )

  expect(attempts).toEqual([[], worker])
})

type TaskOperation = (
  tasks: Effect.Success<ReturnType<typeof makeDelegatedTasks>>,
  id: ThreadId,
) => Effect.Effect<void, WorkspaceError>

const cancellationsDuring = (
  block: TaskOperation,
  history: ReadonlyArray<ThreadEventData>,
  coordinator: ReadonlyArray<ThreadEventData>,
) =>
  run(
    Effect.gen(function* () {
      const { database, cwd, id, events } = yield* savedTask(history, coordinator)
      const other = yield* createCoordinator(database, cwd)
      const saved = yield* events(id)
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const completed = yield* Queue.unbounded<ThreadId>()

      const stalled = signal(entered).pipe(Effect.andThen(Deferred.await(release)))

      const tasks = yield* makeDelegatedTasks(database, threadCatalogLayer(database), {
        submit: () => Effect.as(stalled, taskInput),
        resume: () => Effect.void,
        cancel: (thread) =>
          thread === worker
            ? Effect.as(stalled, Option.none())
            : Effect.succeedSome({ runId, events: saved }),
        cancelInput: () => Effect.succeedSome({ runId, events: [] }),
        withdrawInput: () => Effect.void,
        isRunning: () => false,
      })

      yield* Effect.forkScoped(block(tasks, id))

      yield* Deferred.await(entered)

      const cancelling = yield* Effect.forEach([id, worker, other], (thread) =>
        tasks
          .cancelInput(thread, thread === worker ? taskInput : InputId.make('measure'))
          .pipe(
            Effect.andThen(Queue.offer(completed, thread)),
            Effect.provideService(Scheduler.PreventSchedulerYield, true),
            Effect.forkScoped({ startImmediately: true }),
          ),
      )

      const beforeRelease = yield* Queue.clear(completed)

      yield* signal(release)

      yield* Fiber.joinAll(cancelling)

      return { beforeRelease, other }
    }).pipe(Effect.provide(TestClock.layer())),
  )

test('only an unrelated coordinator can cancel its input during a stalled delivery', async () => {
  const result = await cancellationsDuring((tasks) => tasks.watch, [], parked)

  expect(result.beforeRelease).toEqual([result.other])
})

test('only an unrelated coordinator can cancel its input while cancellation stops a worker', async () => {
  const result = await cancellationsDuring(
    (tasks, id) => tasks.cancel(id, runId),
    accepted,
    cancelledCoordinator,
  )

  expect(result.beforeRelease).toEqual([result.other])
})

test('only an unrelated coordinator can cancel its input while recovery stops a worker', async () => {
  const result = await cancellationsDuring((tasks) => tasks.watch, accepted, cancelledCoordinator)

  expect(result.beforeRelease).toEqual([result.other])
})

const cancellationOrder = (cancel: TaskOperation) =>
  run(
    Effect.gen(function* () {
      const { database, id } = yield* savedTask([])
      const steps = yield* Queue.unbounded<string>()
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()

      const tasks = yield* makeDelegatedTasks(database, threadCatalogLayer(database), {
        submit: () =>
          Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.andThen(Queue.offer(steps, 'submitted')),
            Effect.as(taskInput),
          ),
        resume: () => Effect.void,
        cancel: () => Effect.as(Queue.offer(steps, 'run cancelled'), Option.none()),
        cancelInput: () => Effect.as(Queue.offer(steps, 'input cancelled'), Option.none()),
        withdrawInput: () => Effect.void,
        isRunning: () => false,
      })

      yield* Effect.forkScoped(tasks.watch)

      yield* Deferred.await(entered)

      const cancelling = yield* Effect.forkScoped(cancel(tasks, id), {
        startImmediately: true,
      })

      yield* Queue.offer(steps, 'cancel requested')

      yield* Deferred.succeed(release, undefined)

      yield* Fiber.join(cancelling)

      return yield* Queue.clear(steps)
    }),
  )

test('commits a coordinator cancel only after a delivery in progress finished', async () => {
  const order = await cancellationOrder((tasks, id) => tasks.cancel(id, runId))

  expect(order).toEqual(['cancel requested', 'submitted', 'run cancelled'])
})

test('commits an input cancel only after a delivery in progress finished', async () => {
  const order = await cancellationOrder((tasks, id) =>
    tasks.cancelInput(id, InputId.make('measure')),
  )

  expect(order).toEqual(['cancel requested', 'submitted', 'input cancelled'])
})

const userQuestion = ToolCallId.make('scope')

const answeredAfterReply: ReadonlyArray<ThreadEventData> = [
  ...parked.slice(0, 3),
  {
    _tag: 'ItemCompleted',
    runId,
    responseId,
    item: {
      _tag: 'ToolCall',
      name: 'ask',
      toolCallId: userQuestion,
      arguments: { questions: [{ question: 'Which scope?' }] },
    },
  },
  ...parked.slice(3),
  {
    _tag: 'QuestionAsked',
    runId,
    toolCallId: userQuestion,
    questions: [{ question: 'Which scope?', field: 'ShortText', options: [] }],
  },
  { _tag: 'TaskFinished', runId, toolCallId },
  {
    _tag: 'ToolCallFinished',
    runId,
    toolCallId,
    outcome: { _tag: 'Completed', content: 'Saved reply.' },
  },
  {
    _tag: 'QuestionAnswered',
    runId,
    toolCallId: userQuestion,
    inputId: InputId.make('scope-answer'),
    text: 'The docs.',
  },
  {
    _tag: 'ToolCallFinished',
    runId,
    toolCallId: userQuestion,
    outcome: { _tag: 'Completed', content: 'The docs.' },
  },
]

test('continues a coordinator whose saved answer followed its last saved worker reply', async () => {
  const continued = Deferred.makeUnsafe<ModelRequest>()
  const provider = scriptedProvider([capture(continued)])

  const last = await run(
    Effect.gen(function* () {
      const { database, id } = yield* project

      yield* save(database, id, answeredAfterReply)

      yield* serve(database, provider)

      return yield* Deferred.await(continued)
    }),
  )

  expect(last.runId).toBe(runId)

  expect(last.messages.slice(-2)).toMatchObject([
    { toolCallId, outcome: { _tag: 'Completed', content: 'Saved reply.' } },
    { toolCallId: userQuestion, outcome: { _tag: 'Completed', content: 'The docs.' } },
  ])
})

test('withdraws the queued input of a closed task before the worker takes a new task', async () => {
  const requested = Deferred.makeUnsafe<ModelRequest>()
  const provider = scriptedProvider([capture(requested)])

  const result = await run(
    Effect.gen(function* () {
      const { database, events } = yield* savedTask(accepted.slice(0, 1), reassigned)

      yield* serve(database, provider)

      const request = yield* Deferred.await(requested)

      return { request, worker: yield* events(worker) }
    }),
  )

  expect(result.request.messages).toMatchObject([{ _tag: 'UserMessage', text: 'Shorten it.' }])
  expect(result.request.messages).toHaveLength(1)

  expect(result.worker.slice(0, 2)).toMatchObject([
    { _tag: 'InputQueued', inputId: taskInput },
    { _tag: 'InputWithdrawn', inputId: taskInput },
  ])
})

test('withdraws a queued client input from a worker whose task is still open', async () => {
  const requested = Deferred.makeUnsafe<ModelRequest>()
  const provider = scriptedProvider([capture(requested)])

  const result = await run(
    Effect.gen(function* () {
      const { database, events } = yield* savedTask([
        ...accepted,
        {
          _tag: 'InputQueued',
          attachments: [],
          mentions: [],
          inputId: InputId.make('direct'),
          text: 'Do more.',
          delivery: 'Interrupt',
        },
      ])

      yield* serve(database, provider)

      const request = yield* Deferred.await(requested)

      return { request, worker: yield* events(worker) }
    }),
  )

  expect(result.request).toMatchObject({ threadId: worker, runId: workerRun })
  expect(result.request.messages).toMatchObject([{ _tag: 'UserMessage', text: task }])
  expect(result.request.messages).toHaveLength(1)

  expect(result.worker).toContainEqual(
    expect.objectContaining({ _tag: 'InputWithdrawn', inputId: 'direct' }),
  )
})

test('a confirmed idle worker monitor backs off but a new local task bypasses the safety poll', () =>
  run(
    Effect.gen(function* () {
      const { database, id } = yield* project

      yield* Effect.gen(function* () {
        const submitted = yield* watchIdle(database)

        yield* TestClock.adjust('5 seconds')

        expect(yield* nextMaintenance).toBe(65_000)

        yield* save(database, id, parked)

        expect(yield* Queue.take(submitted)).toBe(worker)

        expect(yield* nextMaintenance).toBe(6000)
      }).pipe(Effect.scoped, Effect.provide(threadDatabaseWorkers(database)))
    }).pipe(Effect.provide(TestClock.layer())),
  ))

const commitExternalDelegation = (database: string, coordinator: ThreadId) => {
  using external = new Database(database)

  external.transaction(() => {
    for (const [index, event] of parked.entries()) {
      external.run('INSERT INTO thread_events VALUES (?, ?, ?, ?)', [
        coordinator,
        index + 1,
        JSON.stringify(event),
        index + 1,
      ])
    }
  })()
}

test('a real reader notice submits an external delegation before the idle safety deadline', () =>
  run(
    Effect.gen(function* () {
      const { database, id, events } = yield* project

      yield* events(id)

      yield* Effect.gen(function* () {
        const storage = yield* serverDatabase(database)

        if (!storage) {
          return yield* Effect.die('Missing database workers')
        }

        const notices = yield* Queue.unbounded<void>()

        yield* storage.monitor('tasks', () => Queue.offerUnsafe(notices, undefined))

        yield* Queue.take(notices)

        const submitted = yield* watchIdle(database)

        yield* TestClock.adjust('5 seconds')

        expect(yield* nextMaintenance).toBe(65_000)

        commitExternalDelegation(database, id)

        yield* Queue.take(notices)

        expect(yield* Queue.take(submitted)).toBe(worker)
        expect(yield* nextMaintenance).toBe(6000)
      }).pipe(Effect.scoped, Effect.provide(threadDatabaseWorkers(database)))
    }).pipe(Effect.provide(TestClock.layer())),
  ))

test('an outstanding request on the monitor reader cannot stall an external delegation', () =>
  run(
    Effect.gen(function* () {
      const { database, id, events } = yield* project

      yield* events(id)

      const blocked = yield* Deferred.make<Worker>()

      class Reader extends Worker {
        override postMessage(message: {
          readonly _tag: string
          readonly enabled: boolean
          readonly text: string
        }) {
          if (message._tag === 'Monitor') {
            this.monitoring = message.enabled
          }

          if (this.monitoring && message._tag === 'Query' && message.text === 'SELECT 42') {
            Deferred.doneUnsafe(blocked, Effect.succeed(this))

            return
          }

          super.postMessage(message)
        }

        monitoring = false
      }

      yield* Effect.gen(function* () {
        const storage = yield* serverDatabase(database)

        if (!storage) {
          return yield* Effect.die('Missing database workers')
        }

        const submitted = yield* watchIdle(database)

        yield* TestClock.adjust('5 seconds')

        expect(yield* nextMaintenance).toBe(65_000)

        yield* Effect.all([storage.reader`SELECT 42`, storage.reader`SELECT 42`], {
          concurrency: 'unbounded',
        }).pipe(Effect.ignore, Effect.forkScoped)

        const busy = yield* Deferred.await(blocked)

        yield* Effect.addFinalizer(() => Effect.sync(() => busy.terminate()))

        commitExternalDelegation(database, id)

        expect(yield* Queue.take(submitted)).toBe(worker)
        expect(yield* nextMaintenance).toBe(6000)
      }).pipe(
        Effect.scoped,
        Effect.provide(
          threadDatabaseWorkers(database, (url, readonly) => {
            if (!readonly) {
              return new Worker(url)
            }

            const reader = new Reader(url)

            reader.addEventListener('message', (event: MessageEvent<{ readonly _tag: string }>) => {
              if (event.data._tag === 'ProjectionChanged') {
                event.stopImmediatePropagation()
              }
            })

            return reader
          }),
        ),
      )
    }).pipe(Effect.provide(TestClock.layer())),
  ))
