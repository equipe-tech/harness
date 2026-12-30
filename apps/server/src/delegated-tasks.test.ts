import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { AgentLoop } from '@harness/agent-loop/agent-loop'
import { ProviderError } from '@harness/agent-loop/model-provider'
import type { ModelRequest } from '@harness/agent-loop/model-provider'
import { savePost, turnOnRoom } from '@harness/agent-loop/room-posts'
import {
  serverDatabase,
  threadDatabaseWorkers,
  threadDatabaseWriter,
} from '@harness/agent-loop/thread-database'
import { projectPendingCalls } from '@harness/agent-loop/thread-status'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, NoticeId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { RoomPostId } from '@harness/contracts/room'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { makeCoordination } from '@harness/thread-runtime/coordination'
import {
  ThreadCatalog,
  threadCatalogLayer,
  makeThreadAuthority,
  readStoredThread,
} from '@harness/thread-runtime/thread-runtime'
import {
  Deferred,
  Effect,
  Exit,
  Fiber,
  FiberSet,
  Layer,
  Option,
  Queue,
  Scheduler,
  Stream,
} from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'

import {
  assistantText,
  hold,
  loopLayer,
  responseEnded,
  scriptedProvider,
  signal,
  stop,
  toolCall,
  withOtherProvider,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { makeDelegatedTasks } from './delegated-tasks.ts'
import {
  capture,
  createThread,
  pollUntil,
  run,
  serve,
  threadProject,
} from './scenario.test-utils.ts'
import { savedEvents } from './thread-attempt.ts'
import { makeThreadCancellation } from './thread-cancellation.ts'
import type { RunOwner } from './thread-cancellation.ts'
import { setCollaboration } from './thread-requests.fixture.ts'
import { projectWork } from './timeline.ts'
import { localWorkspace, WorkspaceReader } from './workspace.ts'

const task = 'Summarize the README.'

const noCheckouts = {
  place: () => Effect.die('unexpected isolated worker'),
  begin: () => Effect.die('unexpected isolated worker'),
  settle: () => Effect.void,
  recover: Effect.void,
}

const noCancellation = {
  attemptOf: () => undefined,
  checkouts: noCheckouts,
  cancel: () => Effect.succeedNone,
  cancelInput: () => Effect.succeedNone,
  withdrawInput: () => Effect.void,
}

const project = Effect.gen(function* () {
  const { database, cwd, id } = yield* threadProject

  const events = (thread: ThreadId) => savedEvents(database, thread)

  const saved = (thread: ThreadId) =>
    Effect.flatMap(ThreadCatalog, (catalog) => catalog.find(thread)).pipe(
      Effect.provide(threadCatalogLayer(database)),
      Effect.map(Option.getOrThrow),
    )

  return { database, cwd, id, events, saved }
})

const delegate = () =>
  Stream.make(toolCall('delegate', 'summarize', { task }), responseEnded('ToolUse'))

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
  expect(result.worker.systemPrompt).toStartWith(`${first.systemPrompt}\n\n# Worker\n\n`)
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

test('reports a coordinator with a pending task as running in the thread list and detail', async () => {
  const { detail, summary } = await run(
    Effect.gen(function* () {
      const { database, id } = yield* project

      yield* Effect.flatMap(ThreadStore, (store) => store.appendBatch(id, parked)).pipe(
        Effect.provide(ThreadStore.sqlite(database)),
      )

      const reader = yield* WorkspaceReader.pipe(
        Effect.provide(localWorkspace(database, yield* makeThreadAuthority)),
      )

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

const savedSummary: ReadonlyArray<ThreadEventData> = [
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
    decision: 'End',
    model: 'stub',
    usage,
    promptCharacters: 411,
  },
]

const summarized: ReadonlyArray<ThreadEventData> = [
  ...savedSummary,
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

test('delivers the saved worker answer after retrying a failed command session closure', async () => {
  const continued = Deferred.makeUnsafe<ModelRequest>()
  const provider = scriptedProvider([capture(continued)])

  const result = await run(
    Effect.gen(function* () {
      const { database, id, events } = yield* savedTask([
        ...accepted,
        { _tag: 'CommandSessionOpened', runId: workerRun, sessionId: 17 },
        ...savedSummary,
      ])

      using db = new Database(database)

      db.run(`
        CREATE TRIGGER reject_closure BEFORE INSERT ON thread_events
        WHEN json_extract(NEW.payload, '$._tag') = 'CommandSessionClosed'
        BEGIN SELECT RAISE(ABORT, 'session closure failed'); END
      `)

      const execution = yield* serve(database, provider)

      yield* TestClock.withLive(
        pollUntil(events(worker), (history) => history.at(-1)?._tag === 'RunPaused'),
      )

      yield* TestClock.withLive(pollUntil(execution.activeRuns, (count) => count === 0))

      db.run('DROP TRIGGER reject_closure')

      yield* TestClock.adjust('1 second')

      const last = yield* Deferred.await(continued)

      return { id, last, worker: yield* events(worker), coordinator: yield* events(id) }
    }).pipe(Effect.provide(TestClock.layer())),
  )

  expect(taskResult(result.last)).toEqual({
    _tag: 'ToolResult',
    toolCallId,
    outcome: { _tag: 'Completed', content: 'Worker saved-worker finished:\n\nSaved summary.' },
  })

  expect(result.worker.slice(-3)).toMatchObject([
    { _tag: 'RunPaused', runId: workerRun, reason: 'ThreadStoreFailed' },
    { _tag: 'CommandSessionClosed', runId: workerRun, sessionId: 17, reason: 'Lost' },
    { _tag: 'RunEnded', runId: workerRun },
  ])

  expect(result.coordinator.filter(({ _tag }) => _tag === 'TaskFinished')).toHaveLength(1)
  expect(provider.requests.map(({ threadId }) => threadId)).toEqual([result.id])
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
})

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

test('recovers the saved task worktrees when it starts to watch', () =>
  run(
    Effect.gen(function* () {
      const { database } = yield* project
      const recovered = yield* Deferred.make<void>()

      const tasks = yield* makeDelegatedTasks(database, threadCatalogLayer(database), {
        ...noCancellation,
        checkouts: { ...noCheckouts, recover: signal(recovered) },
        submit: () => Effect.die('unexpected submit'),
        resume: () => Effect.die('unexpected resume'),
        isRunning: () => false,
      })

      yield* Effect.forkScoped(tasks.watch)

      yield* Deferred.await(recovered)
    }),
  ))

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

test('a parked coordinator with a notice is not resumed until collaboration is on again', () =>
  run(
    Effect.gen(function* () {
      const { database, id } = yield* savedTask(accepted, [
        ...parked,
        {
          _tag: 'ThreadNoticeQueued',
          notice: NoticeId.make('hold'),
          source: ThreadId.make('lead'),
          text: 'Hold.',
        },
      ])

      const attempts = yield* Queue.unbounded<ThreadId>()

      yield* setCollaboration(database, false)

      const tasks = yield* makeDelegatedTasks(database, threadCatalogLayer(database), {
        submit: () => Effect.succeed(taskInput),
        resume: (thread) => Effect.asVoid(Queue.offer(attempts, thread)),
        ...noCancellation,
        isRunning: (thread) => thread === worker,
      })

      yield* Effect.forkScoped(tasks.watch)

      expect(yield* nextMaintenance).toBe(1000)

      expect(yield* Queue.clear(attempts)).toEqual([])

      yield* setCollaboration(database, true)

      yield* TestClock.adjust('1 second')

      expect(yield* Queue.take(attempts)).toBe(id)
    }).pipe(Effect.provide(TestClock.layer())),
  ))

const parkedRoom = Effect.gen(function* () {
  const fixture = yield* savedTask(accepted)
  const { database, cwd, id } = fixture
  const source = yield* createThread(database, cwd)

  const { groups } = yield* makeCoordination(database).group({
    action: 'create',
    project: cwd,
    name: 'Docs',
    threads: [source, id],
  })

  const writer = threadDatabaseWriter(database)

  yield* SqlClient.SqlClient.use((sql) =>
    turnOnRoom(sql, { project: cwd, group: groups[0]?.id ?? 'missing' }),
  ).pipe(Effect.provide(writer))

  const post = (text: string) =>
    SqlClient.SqlClient.use((sql) =>
      savePost(sql, {
        threadId: source,
        runId: RunId.make('source'),
        post: RoomPostId.make(text),
        text,
      }),
    ).pipe(Effect.provide(writer))

  return { ...fixture, post }
})

const roomNotes = (request: ModelRequest) =>
  request.messages.flatMap((message) =>
    message._tag === 'RunNote' && message.text.includes('from thread') ? [message.text] : [],
  )

test('a parked coordinator reads a signalled post, parks again and finds another on a tick', () =>
  run(
    Effect.gen(function* () {
      const { database, cwd, id, events, post } = yield* parkedRoom
      const working = yield* Deferred.make<void>()
      const first = yield* Deferred.make<ModelRequest>()
      const second = yield* Deferred.make<ModelRequest>()
      const provider = scriptedProvider([() => hold(working), capture(first), capture(second)])
      const execution = yield* serve(database, provider, cwd)

      const parkedAgain = TestClock.withLive(
        pollUntil(
          Effect.sync(() => execution.agentBusy(id)),
          (busy) => !busy,
        ),
      )

      yield* Deferred.await(working)

      yield* post('First finding')

      yield* execution.signalRead(id)

      expect(roomNotes(yield* Deferred.await(first))).toEqual([
        expect.stringContaining('First finding'),
      ])

      yield* parkedAgain

      yield* post('Second finding')

      yield* TestClock.adjust('1 second')

      expect(roomNotes(yield* Deferred.await(second))).toEqual([
        expect.stringContaining('First finding'),
        expect.stringContaining('Second finding'),
      ])

      yield* parkedAgain

      expect(provider.requests.map((request) => request.runId)).toEqual([workerRun, runId, runId])
      expect(projectPendingCalls(yield* events(id))).toMatchObject([{ worker, toolCallId }])
    }).pipe(Effect.provide(TestClock.layer())),
  ))

test('a parked coordinator stops resuming after a refused room read until collaboration returns', () =>
  run(
    Effect.gen(function* () {
      const { database, id, events, post } = yield* parkedRoom
      const provider = scriptedProvider([stop])
      const attempts: Array<ThreadId> = []
      const before = yield* events(id)

      yield* post('Still unread')

      const tasks = yield* makeDelegatedTasks(database, threadCatalogLayer(database), {
        ...noCancellation,
        isRunning: (thread) => thread === worker,
        submit: () => Effect.die('Unexpected submit'),
        resume: (thread) =>
          Effect.gen(function* () {
            attempts.push(thread)

            if (attempts.length === 1) {
              yield* setCollaboration(database, false)
            }

            yield* AgentLoop.use((loop) => loop.run(thread))
          }).pipe(Effect.provide(loopLayer(provider.layer, [], database)), Effect.orDie),
      })

      yield* Effect.forkScoped(tasks.watch)

      yield* nextMaintenance

      expect(attempts).toEqual([id])

      const tick = Effect.andThen(TestClock.adjust('1 second'), nextMaintenance)

      yield* Effect.repeat(tick, { times: 9 })

      expect(attempts).toEqual([id])
      expect(yield* events(id)).toEqual(before)
      expect(provider.requests).toHaveLength(0)

      yield* setCollaboration(database, true)

      yield* tick

      yield* tick

      expect(attempts).toEqual([id, id])
      expect(provider.requests).toHaveLength(1)
      expect(roomNotes(provider.requestAt(0))).toEqual([expect.stringContaining('Still unread')])
    }).pipe(Effect.provide(TestClock.layer())),
  ))

const ownerlessCoordinator = (id: ThreadId, owned = () => false) =>
  Effect.gen(function* () {
    const checking = yield* Queue.unbounded<void>()

    return {
      isRunning: (thread: ThreadId) => {
        if (thread === id) {
          Queue.offerUnsafe(checking, undefined)
        }

        return thread === id && owned()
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

const isolatedParked = parked.map((event) =>
  event._tag === 'TaskDelegated' ? { ...event, isolation: { base: 'base' } } : event,
)

test.each([
  ['before it submits the task', [], []],
  ['and stops the run that already took the task', accepted, [worker]],
])(
  'continues the coordinator for a worktree that cannot be created %s',
  async (_name, saved, stopped) => {
    const observed = await run(
      Effect.gen(function* () {
        const { database, cwd, id } = yield* savedTask(saved, isolatedParked)
        const started = yield* Queue.unbounded<ThreadId>()
        const cancelled = yield* Queue.unbounded<ThreadId>()
        const { isRunning, reconcileBeforeTick } = yield* ownerlessCoordinator(id)

        const tasks = yield* makeDelegatedTasks(database, threadCatalogLayer(database), {
          ...noCancellation,
          cancel: (thread) => Effect.as(Queue.offer(cancelled, thread), Option.none()),
          checkouts: {
            ...noCheckouts,
            place: () => Effect.succeed({ cwd, systemPrompt: '', project: cwd }),
            begin: () => Effect.succeed(false),
          },
          submit: ({ id: thread }) => Effect.as(Queue.offer(started, thread), taskInput),
          resume: (thread) => Effect.asVoid(Queue.offer(started, thread)),
          isRunning,
        })

        yield* Effect.forkScoped(tasks.watch)

        yield* reconcileBeforeTick(tasks.wake)

        return {
          id,
          started: yield* Queue.clear(started),
          cancelled: yield* Queue.clear(cancelled),
        }
      }).pipe(Effect.provide(TestClock.layer())),
    )

    expect(observed.started).toEqual([observed.id])
    expect(observed.cancelled).toEqual(stopped)
  },
)

test('delivers pending calls while the coordinator runs and resumes it only afterwards', async () => {
  const observed = await run(
    Effect.gen(function* () {
      const { database, id } = yield* savedTask([])
      const submitted = yield* Queue.unbounded<ThreadId>()
      const resumed = yield* Queue.unbounded<ThreadId>()
      let running = true
      let attempts = 0
      const { isRunning, reconcileBeforeTick } = yield* ownerlessCoordinator(id, () => running)

      const tasks = yield* makeDelegatedTasks(database, threadCatalogLayer(database), {
        submit: ({ id: thread }) =>
          Queue.offer(submitted, thread).pipe(
            Effect.andThen(
              Effect.suspend(() => {
                attempts += 1

                return attempts === 1
                  ? Effect.fail(new WorkspaceError({ reason: 'Busy' }))
                  : Effect.succeed(taskInput)
              }),
            ),
          ),
        resume: (thread) => Effect.asVoid(Queue.offer(resumed, thread)),
        ...noCancellation,
        isRunning,
      })

      yield* Effect.forkScoped(tasks.watch)

      yield* reconcileBeforeTick(tasks.wake)

      const first = yield* Queue.clear(submitted)

      yield* TestClock.adjust('1 second')

      yield* reconcileBeforeTick(tasks.wake)

      const retried = yield* Queue.clear(submitted)

      yield* save(database, id, [followUp])

      yield* reconcileBeforeTick(tasks.wake)

      const whileRunning = yield* Queue.clear(resumed)

      running = false

      yield* reconcileBeforeTick(tasks.wake)

      const afterwards = yield* Queue.clear(resumed)

      running = true

      yield* save(database, worker, [...accepted, ...summarized])

      yield* reconcileBeforeTick(tasks.wake)

      return { id, first, retried, whileRunning, afterwards, replied: yield* Queue.clear(resumed) }
    }).pipe(Effect.provide(TestClock.layer())),
  )

  expect(observed).toMatchObject({
    first: [worker],
    retried: [worker],
    whileRunning: [],
    afterwards: [observed.id],
    replied: [],
  })
})

const stoppedCall: ReadonlyArray<ThreadEventData> = [
  { _tag: 'TaskFinished', runId, toolCallId },
  { _tag: 'ToolCallFinished', runId, toolCallId, outcome: { _tag: 'Cancelled' } },
]

const pausedCall: ReadonlyArray<ThreadEventData> = [
  { _tag: 'RunPaused', runId, reason: 'ProviderFailed', message: 'The provider failed.' },
]

test('delivers a call that a new coordinator attempt made, and reads nothing new before', async () => {
  const observed = await run(
    Effect.gen(function* () {
      const { database, id } = yield* savedTask([])
      const submitted = yield* Queue.unbounded<ThreadId>()
      const second = ThreadId.make('second-worker')
      let attempt = {}
      const { isRunning, reconcileBeforeTick } = yield* ownerlessCoordinator(id, () => true)

      const tasks = yield* makeDelegatedTasks(database, threadCatalogLayer(database), {
        submit: ({ id: thread }) =>
          Effect.as(Queue.offer(submitted, thread), InputId.make('submitted')),
        resume: () => Effect.void,
        ...noCancellation,
        attemptOf: () => attempt,
        isRunning,
      })

      yield* Effect.forkScoped(tasks.watch)

      yield* reconcileBeforeTick(tasks.wake)

      const first = yield* Queue.clear(submitted)

      yield* save(database, id, [
        {
          _tag: 'TaskDelegated',
          runId,
          toolCallId: ToolCallId.make('second'),
          worker: second,
          task,
        },
      ])

      yield* reconcileBeforeTick(tasks.wake)

      const sameAttempt = yield* Queue.clear(submitted)

      attempt = {}

      yield* reconcileBeforeTick(tasks.wake)

      return { first, sameAttempt, newAttempt: yield* Queue.clear(submitted), second }
    }).pipe(Effect.provide(TestClock.layer())),
  )

  expect(observed).toMatchObject({
    first: [worker],
    sameAttempt: [],
    newAttempt: [observed.second],
  })
})

test.each([
  ['submit', 'a stop closed', [], stoppedCall],
  ['resume', 'a stop closed', accepted, stoppedCall],
  ['submit', 'a pause of the coordinator held', [], pausedCall],
  ['resume', 'a pause of the coordinator held', accepted, pausedCall],
])(
  'does not %s a call that %s while its delivery was in flight',
  async (_name, _cause, saved, held) => {
    const started = await run(
      Effect.gen(function* () {
        const { database, id } = yield* savedTask(saved)
        const delivered = yield* Queue.unbounded<ThreadId>()
        const { isRunning, reconcileBeforeTick } = yield* ownerlessCoordinator(id)

        const stop = save(database, id, held).pipe(Effect.orDie)

        const stoppingInFlight = Layer.effect(
          ThreadCatalog,
          Effect.map(ThreadCatalog, (catalog) =>
            ThreadCatalog.of({
              ...catalog,
              prepareWorker: (...args) => stop.pipe(Effect.andThen(catalog.prepareWorker(...args))),
            }),
          ),
        ).pipe(Layer.provide(threadCatalogLayer(database)))

        const tasks = yield* makeDelegatedTasks(database, stoppingInFlight, {
          submit: ({ id: thread }) => Effect.as(Queue.offer(delivered, thread), taskInput),
          resume: (thread) => Effect.asVoid(Queue.offer(delivered, thread)),
          ...noCancellation,
          isRunning,
        })

        yield* Effect.forkScoped(tasks.watch)

        yield* reconcileBeforeTick(tasks.wake)

        return (yield* Queue.clear(delivered)).filter((thread) => thread === worker)
      }).pipe(Effect.provide(TestClock.layer())),
    )

    expect(started).toEqual([])
  },
)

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

      return (yield* execution.authority.withOwnership(worker, () => events(worker))).at(-1)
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

const cancellationFor = (database: string, owner: (id: ThreadId) => RunOwner | undefined) =>
  Effect.map(makeThreadAuthority, (authority) =>
    makeThreadCancellation({
      database,
      read: (id) => readStoredThread(database, id),
      authority,
      owner,
      pausedInbox: () => undefined,
      isRunning: () => false,
      ownershipChanged: () => undefined,
    }),
  )

const cancellationOwners: ReadonlyArray<
  readonly [string, (loop: AgentLoop['Service'], id: ThreadId) => RunOwner | undefined]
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
            ...noCancellation,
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

const failingStops = Effect.fnUntraced(function* (busyAt?: number) {
  const { database, cwd, id } = yield* savedTask(accepted.slice(0, 1), cancelledCoordinator)
  const other = yield* createCoordinator(database, cwd)

  yield* save(database, other, [
    ...parked.slice(0, -1),
    { _tag: 'TaskDelegated', runId, toolCallId, worker: busyWorker, task },
  ])

  const attempts = yield* Queue.unbounded<InputId>()
  const coordinator = yield* ownerlessCoordinator(other)
  let attempted = 0

  const tasks = yield* makeDelegatedTasks(database, threadCatalogLayer(database), {
    ...noCancellation,
    submit: () => Effect.succeed(taskInput),
    resume: () => Effect.void,
    isRunning: (thread) => coordinator.isRunning(thread) || thread === other,
    withdrawInput: (_, input) =>
      Queue.offer(attempts, input).pipe(
        Effect.andThen(
          Effect.suspend(() => {
            attempted += 1

            return Effect.fail(
              new WorkspaceError({ reason: attempted === busyAt ? 'Busy' : 'Unavailable' }),
            )
          }),
        ),
      ),
  })

  yield* Effect.forkScoped(tasks.watch)

  yield* nextMaintenance

  yield* coordinator.reconcileBeforeTick(tasks.wake)

  const started = yield* Queue.clear(attempts)

  const ticks = Effect.fnUntraced(function* (count: number) {
    const perTick: Array<number> = []

    for (let tick = 0; tick < count; tick++) {
      yield* nextMaintenance

      yield* TestClock.adjust('1 second')

      yield* coordinator.reconcileBeforeTick(tasks.wake)

      perTick.push((yield* Queue.clear(attempts)).length)
    }

    return perTick
  })

  const observe = Effect.gen(function* () {
    tasks.taskFinished(id, runId)

    yield* coordinator.reconcileBeforeTick(tasks.wake)

    return (yield* Queue.clear(attempts)).length
  })

  return { database, id, started, ticks, observe }
})

test.each([
  ['after ten attempts', undefined, [1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0]],
  ['after ten counted attempts when one stop was busy', 10, [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0]],
])('retries a failed worker stop once per tick and gives up %s', (_name, busyAt, expected) =>
  run(
    Effect.gen(function* () {
      const { started, ticks } = yield* failingStops(busyAt)

      expect(started).toEqual([taskInput])
      expect(yield* ticks(11)).toEqual(expected)
    }).pipe(Effect.provide(TestClock.layer())),
  ),
)

const count = (perTick: ReadonlyArray<number>) =>
  perTick.reduce((total, attempts) => total + attempts, 0)

test('keeps one stop budget for a closed task that is seen again, and gives a later one its own', () =>
  run(
    Effect.gen(function* () {
      const { database, id, started, ticks, observe } = yield* failingStops()
      const again = ToolCallId.make('again')

      const partly = count(yield* ticks(3))
      const seenPartly = yield* observe
      const rest = count(yield* ticks(12))
      const seenSpent = yield* observe
      const spent = count(yield* ticks(3))

      yield* save(database, id, [
        { _tag: 'TaskDelegated', runId, toolCallId: again, worker, task },
        { _tag: 'TaskFinished', runId, toolCallId: again },
        { _tag: 'ToolCallFinished', runId, toolCallId: again, outcome: { _tag: 'Cancelled' } },
      ])

      const later = (yield* observe) + count(yield* ticks(12))

      expect({
        first: started.length + partly + seenPartly + rest,
        seenSpent,
        spent,
        later,
      }).toEqual({ first: 10, seenSpent: 0, spent: 0, later: 10 })
    }).pipe(Effect.provide(TestClock.layer())),
  ))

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
        ...noCancellation,
        submit: () => Effect.succeed(taskInput),
        resume: (thread) => Effect.asVoid(Queue.offer(resumed, thread)),
        cancel: (thread, run) => Effect.as(Queue.offer(cancelled, [thread, run]), Option.none()),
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
        ...noCancellation,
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

const cancellationsDuring = (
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
        ...noCancellation,
        submit: () => Effect.as(stalled, taskInput),
        resume: () => Effect.void,
        cancel: (thread) =>
          thread === worker
            ? Effect.as(stalled, Option.none())
            : Effect.succeedSome({ runId, events: saved }),
        cancelInput: () => Effect.succeedSome({ runId, events: [] }),
        isRunning: () => false,
      })

      yield* Effect.forkScoped(tasks.watch)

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
  const result = await cancellationsDuring([], parked)

  expect(result.beforeRelease).toEqual([result.other])
})

test('only an unrelated coordinator can cancel its input while recovery stops a worker', async () => {
  const result = await cancellationsDuring(accepted, cancelledCoordinator)

  expect(result.beforeRelease).toEqual([result.other])
})

test('commits a coordinator cancel only after a delivery in progress finished', async () => {
  const order = await run(
    Effect.gen(function* () {
      const { database, id } = yield* savedTask([])
      const steps = yield* Queue.unbounded<string>()
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()

      const tasks = yield* makeDelegatedTasks(database, threadCatalogLayer(database), {
        ...noCancellation,
        submit: () =>
          Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.andThen(Queue.offer(steps, 'submitted')),
            Effect.as(taskInput),
          ),
        resume: () => Effect.void,
        cancel: () => Effect.as(Queue.offer(steps, 'run cancelled'), Option.none()),
        cancelInput: () => Effect.as(Queue.offer(steps, 'input cancelled'), Option.none()),
        isRunning: () => false,
      })

      yield* Effect.forkScoped(tasks.watch)

      yield* Deferred.await(entered)

      const cancelling = yield* Effect.forkScoped(tasks.cancel(id, runId), {
        startImmediately: true,
      })

      yield* Queue.offer(steps, 'cancel requested')

      yield* Deferred.succeed(release, undefined)

      yield* Fiber.join(cancelling)

      return yield* Queue.clear(steps)
    }),
  )

  expect(order).toEqual(['cancel requested', 'submitted', 'run cancelled'])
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
      external.run(
        'INSERT INTO thread_events (thread_id, sequence, payload, recorded_at) VALUES (?, ?, ?, ?)',
        [coordinator, index + 1, JSON.stringify(event), index + 1],
      )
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

        yield* storage.reader`SELECT 1`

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
      }).pipe(Effect.scoped, Effect.provide(threadDatabaseWorkers(database, undefined, 250)))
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

        yield* storage.reader`SELECT 1`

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
          threadDatabaseWorkers(
            database,
            (url, readonly) => {
              if (!readonly) {
                return new Worker(url)
              }

              const reader = new Reader(url)

              reader.addEventListener(
                'message',
                (event: MessageEvent<{ readonly _tag: string }>) => {
                  if (event.data._tag === 'ProjectionChanged') {
                    event.stopImmediatePropagation()
                  }
                },
              )

              return reader
            },
            500,
          ),
        ),
      )
    }).pipe(Effect.provide(TestClock.layer())),
  ))

const otherWorker = ThreadId.make('other-worker')
const plainWorker = ThreadId.make('plain-worker')

const heldSetupOf = Effect.fnUntraced(function* (delegations: ReadonlyArray<ThreadEventData>) {
  const { database, cwd, id } = yield* savedTask(
    [],
    [
      ...delegations,
      {
        _tag: 'TaskDelegated',
        runId,
        toolCallId: ToolCallId.make('plain'),
        worker: plainWorker,
        task,
      },
    ],
  )

  const other = yield* createCoordinator(database, cwd)

  yield* save(database, other, [
    ...parked.slice(0, -1),
    { _tag: 'TaskDelegated', runId, toolCallId, worker: otherWorker, task },
  ])

  const steps = yield* Queue.unbounded<string>()
  const entered = yield* Deferred.make<void>()
  const release = yield* Deferred.make<void>()

  const execution = {
    ...noCancellation,
    checkouts: {
      ...noCheckouts,
      place: () => Effect.succeed({ cwd, systemPrompt: '', project: cwd }),
      begin: () =>
        signal(entered).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.onInterrupt(() => Queue.offer(steps, 'setup interrupted')),
          Effect.as(true),
        ),
    },
    submit: ({ id: thread, inputId }: { readonly id: ThreadId; readonly inputId: InputId }) =>
      save(database, thread, acceptedTask(inputId, workerRun, task)).pipe(
        Effect.orDie,
        Effect.andThen(Queue.offer(steps, `submit ${thread}`)),
        Effect.as(inputId),
      ),
    resume: (thread: ThreadId) => Effect.asVoid(Queue.offer(steps, `resume ${thread}`)),
    isRunning: (thread: ThreadId) => thread !== id && thread !== other,
  }

  return {
    database,
    cwd,
    id,
    other,
    steps,
    entered,
    release,
    execution,
    start: (server: Parameters<typeof makeDelegatedTasks>[2]) =>
      Effect.tap(makeDelegatedTasks(database, threadCatalogLayer(database), server), ({ watch }) =>
        Effect.forkScoped(watch),
      ),
  }
})

const heldSetup = heldSetupOf(isolatedParked)

test('resumes a coordinator while the worktree of another coordinator is still being set up', () =>
  run(
    Effect.gen(function* () {
      const { database, id, other, steps, entered, release, execution, start } = yield* heldSetup
      const tasks = yield* start(execution)

      yield* Deferred.await(entered)

      expect((yield* Queue.takeN(steps, 2)).toSorted()).toEqual([
        'submit other-worker',
        'submit plain-worker',
      ])

      tasks.taskFinished(id, runId)

      yield* save(database, plainWorker, summarized)

      yield* tasks.wake

      yield* save(database, otherWorker, summarized)

      yield* tasks.wake

      expect(yield* Queue.take(steps)).toBe(`resume ${other}`)

      yield* nextMaintenance

      yield* tasks.wake

      yield* nextMaintenance

      expect(yield* Queue.clear(steps)).toEqual([])

      yield* signal(release)

      expect(yield* Queue.takeN(steps, 2)).toEqual(['submit saved-worker', `resume ${id}`])

      yield* tasks.cancel(id, runId)

      expect((yield* Queue.clear(steps)).filter((step) => step.startsWith('submit'))).toEqual([])
    }).pipe(Effect.provide(TestClock.layer())),
  ))

const cancelledSetup: ReadonlyArray<ThreadEventData> = [
  ...[toolCallId, ToolCallId.make('plain')].flatMap((call): ReadonlyArray<ThreadEventData> => [
    { _tag: 'TaskFinished', runId, toolCallId: call },
    { _tag: 'ToolCallFinished', runId, toolCallId: call, outcome: { _tag: 'Cancelled' } },
  ]),
  { _tag: 'RunCancelled', runId },
]

const closings: ReadonlyArray<
  readonly [
    name: string,
    close: (
      server: Pick<Effect.Success<ReturnType<typeof makeDelegatedTasks>>, 'cancel'>,
      database: string,
      id: ThreadId,
    ) => Effect.Effect<unknown, unknown>,
  ]
> = [
  ['the user cancels', ({ cancel }, _database, id) => cancel(id, runId)],
  ['another process cancels', (_server, database, id) => save(database, id, cancelledSetup)],
]

test.each(closings)(
  'continues other coordinators and starts no worker when %s during its worktree setup',
  (_name, close) =>
    run(
      Effect.gen(function* () {
        const { database, id, other, steps, entered, release, execution, start } = yield* heldSetup
        const settled = yield* Queue.unbounded<ThreadId>()

        const tasks = yield* start({
          ...execution,
          cancel: (thread: ThreadId) =>
            Effect.gen(function* () {
              if (thread !== id) {
                return Option.none()
              }

              yield* save(database, id, cancelledSetup).pipe(Effect.orDie)

              return Option.some({
                runId,
                events: yield* savedEvents(database, id).pipe(Effect.orDie),
              })
            }),
          checkouts: {
            ...execution.checkouts,
            settle: (_coordinator: ThreadId, thread: ThreadId) =>
              (thread === worker ? Deferred.await(release) : Effect.void).pipe(
                Effect.andThen(Queue.offer(settled, thread)),
              ),
          },
        })

        yield* Deferred.await(entered)

        yield* Queue.takeN(steps, 2)

        yield* close(tasks, database, id)

        yield* tasks.wake

        expect(yield* Queue.take(settled)).toBe(plainWorker)

        yield* save(database, otherWorker, summarized)

        yield* tasks.wake

        expect(yield* Queue.take(steps)).toBe(`resume ${other}`)

        yield* signal(release)

        expect(yield* Queue.take(settled)).toBe(worker)
        expect(yield* Queue.clear(steps)).toEqual([])
      }).pipe(Effect.provide(TestClock.layer())),
    ),
)

const isolatedTask = (name: string): ThreadEventData => ({
  _tag: 'TaskDelegated',
  runId,
  toolCallId: ToolCallId.make(name),
  worker: ThreadId.make(name),
  task,
  isolation: { base: 'base' },
})

test.each([
  ['keep running', true, ['submit first', 'submit second']],
  ['cannot start', false, ['resume coordinator']],
])('sets up each worktree once for two workers that %s', (_name, usable, expected) =>
  run(
    Effect.gen(function* () {
      const { database, cwd, steps, execution, start } = yield* heldSetupOf(parked)
      const begun = yield* Queue.unbounded<string>()
      const coordinator = yield* createCoordinator(database, cwd)
      const first = yield* Deferred.make<void>()
      const second = yield* Deferred.make<void>()

      yield* save(database, coordinator, [
        ...parked.slice(0, -1),
        ...['first', 'second'].map(isolatedTask),
      ])

      yield* start({
        ...execution,
        checkouts: {
          ...execution.checkouts,
          begin: (_coordinator, { worker: thread }) =>
            Queue.offer(begun, thread).pipe(
              Effect.andThen(Deferred.await(thread === 'first' ? first : second)),
              Effect.as(usable),
            ),
        },
        resume: (thread) =>
          Effect.asVoid(
            Queue.offer(steps, `resume ${thread === coordinator ? 'coordinator' : thread}`),
          ),
        isRunning: (thread) => thread !== coordinator && execution.isRunning(thread),
      })

      expect((yield* Queue.takeN(begun, 2)).toSorted()).toEqual(['first', 'second'])

      yield* Queue.takeN(steps, 3)

      yield* signal(first)

      yield* TestClock.adjust('1 second')

      yield* nextMaintenance

      yield* signal(second)

      expect((yield* Queue.takeN(steps, expected.length)).toSorted()).toEqual(expected)

      for (let tick = 0; tick < 3; tick += 1) {
        yield* nextMaintenance

        yield* TestClock.adjust('1 second')
      }

      yield* nextMaintenance

      expect(yield* Queue.clear(begun)).toEqual([])
    }).pipe(Effect.provide(TestClock.layer())),
  ),
)

test('sets up at most eight worktrees at once for all coordinators', () =>
  run(
    Effect.gen(function* () {
      const { database, cwd, other, steps, release, execution, start } = yield* heldSetup
      const begun = yield* Queue.unbounded<ThreadId>()

      const isolated = Array.from({ length: 12 }, (_, index) => ThreadId.make(`isolated-${index}`))

      yield* Effect.forEach([0, 4, 8], (first) =>
        Effect.gen(function* () {
          const coordinator = yield* createCoordinator(database, cwd)

          yield* save(database, coordinator, [
            ...parked.slice(0, -1),
            ...isolated.slice(first, first + 4).map(isolatedTask),
          ])
        }),
      )

      const tasks = yield* start({
        ...execution,
        checkouts: {
          ...execution.checkouts,
          begin: (_coordinator: ThreadId, { worker: thread }: { readonly worker: ThreadId }) =>
            Queue.offer(begun, thread).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.as(true),
            ),
        },
      })

      const first = yield* Queue.takeN(begun, 8)

      yield* Queue.takeN(steps, 2)

      yield* save(database, otherWorker, summarized)

      yield* tasks.wake

      expect(yield* Queue.take(steps)).toBe(`resume ${other}`)

      expect(yield* Queue.clear(begun)).toEqual([])

      yield* signal(release)

      expect([...first, ...(yield* Queue.takeN(begun, 5))].toSorted()).toEqual(
        [...isolated, worker].toSorted(),
      )

      expect((yield* Queue.takeN(steps, 13)).toSorted()).toEqual(
        [...isolated, worker].map((thread) => `submit ${thread}`).toSorted(),
      )
    }).pipe(Effect.provide(TestClock.layer())),
  ))

test('resumes a coordinator for each reply while eight worktree setups are held', () =>
  run(
    Effect.gen(function* () {
      const { database, cwd, id, steps, execution, start } = yield* heldSetup
      const begun = yield* Queue.unbounded<ThreadId>()
      const replying = yield* createCoordinator(database, cwd)
      const shared = ThreadId.make('shared')
      const isolated = ThreadId.make('isolated')

      yield* save(
        database,
        id,
        Array.from({ length: 7 }, (_, index) => isolatedTask(`held-${index}`)),
      )

      yield* save(database, replying, [
        ...parked.slice(0, -1),
        { _tag: 'TaskDelegated', runId, toolCallId: ToolCallId.make(shared), worker: shared, task },
        isolatedTask(isolated),
      ])

      yield* Effect.forEach([shared, isolated], (thread) =>
        Effect.flatMap(ThreadCatalog, ({ prepareWorker }) => prepareWorker(thread, replying)).pipe(
          Effect.provide(threadCatalogLayer(database)),
          Effect.andThen(
            save(database, thread, acceptedTask(InputId.make(`task:${thread}`), workerRun, task)),
          ),
        ),
      )

      const tasks = yield* start({
        ...execution,
        checkouts: {
          ...execution.checkouts,
          begin: (_coordinator, { worker: thread }) =>
            Effect.andThen(Queue.offer(begun, thread), Effect.never),
        },
        isRunning: (thread) => thread !== replying && execution.isRunning(thread),
      })

      yield* Queue.takeN(begun, 8)

      yield* Queue.takeN(steps, 2)

      for (const thread of [shared, isolated]) {
        yield* save(database, thread, summarized)

        yield* tasks.wake

        expect(yield* Queue.take(steps)).toBe(`resume ${replying}`)
      }
    }).pipe(Effect.provide(TestClock.layer())),
  ))

test('continues other coordinators while a failed worker stop waits for a worktree setup', () =>
  run(
    Effect.gen(function* () {
      const { database, id, other, steps, entered, release, execution, start } = yield* heldSetup
      const settled = yield* Queue.unbounded<ThreadId>()
      let refused = false

      yield* save(database, worker, acceptedTask(InputId.make('earlier'), workerRun, task))

      const tasks = yield* start({
        ...execution,
        cancel: (thread) =>
          Effect.suspend(() => {
            if (thread !== worker || refused) {
              return Effect.succeedNone
            }

            refused = true

            return Effect.fail(new WorkspaceError({ reason: 'Unavailable' }))
          }),
        checkouts: {
          ...execution.checkouts,
          settle: (_coordinator: ThreadId, thread: ThreadId) =>
            (thread === worker ? Deferred.await(release) : Effect.void).pipe(
              Effect.andThen(Queue.offer(settled, thread)),
            ),
        },
      })

      yield* Deferred.await(entered)

      yield* Queue.takeN(steps, 2)

      yield* save(database, id, cancelledSetup)

      yield* tasks.wake

      expect(yield* Queue.take(settled)).toBe(plainWorker)

      yield* nextMaintenance

      yield* TestClock.adjust('1 second')

      yield* save(database, otherWorker, summarized)

      yield* tasks.wake

      expect(yield* Queue.take(steps)).toBe(`resume ${other}`)
      expect(refused).toBe(true)

      yield* signal(release)

      yield* nextMaintenance

      yield* TestClock.adjust('1 second')

      expect(yield* Queue.take(settled)).toBe(worker)
    }).pipe(Effect.provide(TestClock.layer())),
  ))

test('forgets a refused worktree setup when its call is no longer pending', () =>
  run(
    Effect.gen(function* () {
      const { database, id, execution, start } = yield* heldSetup
      const begun = yield* Queue.unbounded<string>()

      yield* save(database, id, [isolatedTask('refused')])

      const pass = Effect.andThen(TestClock.adjust('1 second'), nextMaintenance)

      yield* start({
        ...execution,
        checkouts: {
          ...execution.checkouts,
          begin: (_coordinator, { worker: thread }) =>
            thread === worker ? Effect.never : Effect.as(Queue.offer(begun, thread), false),
        },
      })

      expect(yield* Queue.take(begun)).toBe('refused')

      yield* nextMaintenance

      yield* pass

      expect(yield* Queue.clear(begun)).toEqual([])

      yield* save(database, id, [
        { _tag: 'RunPaused', runId, reason: 'ProviderFailed', message: 'The provider failed.' },
      ])

      yield* pass

      yield* save(database, id, [
        followUp,
        { _tag: 'InputAccepted', runId, inputId: followUp.inputId },
      ])

      yield* pass

      expect(yield* Queue.clear(begun)).toEqual(['refused'])
    }).pipe(Effect.provide(TestClock.layer())),
  ))

test('stops a worktree setup with the server and delivers each call once after a restart', () =>
  run(
    Effect.gen(function* () {
      const { database, steps, entered, release, execution, start } = yield* heldSetup

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* start(execution)

          yield* Deferred.await(entered)

          yield* Queue.takeN(steps, 2)
        }),
      )

      expect(yield* Queue.clear(steps)).toEqual(['setup interrupted'])

      yield* signal(release)

      const restarted = yield* start(execution)

      expect(yield* Queue.take(steps)).toBe('submit saved-worker')

      yield* save(database, worker, summarized)

      yield* restarted.wake

      expect(yield* Queue.take(steps)).toStartWith('resume ')

      const submitted = yield* Effect.forEach([worker, plainWorker, otherWorker], (thread) =>
        savedEvents(database, thread),
      )

      expect(
        submitted.map((events) => events.filter(({ _tag }) => _tag === 'InputQueued').length),
      ).toEqual([1, 1, 1])
    }).pipe(Effect.provide(TestClock.layer())),
  ))
