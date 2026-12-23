import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Deferred, Effect, Fiber, Layer, Stream } from 'effect'

import {
  assistantText,
  delegatePair,
  hold,
  loopLayer,
  responseEnded,
  scriptedProvider,
  signal,
  stop,
  thread,
  toolCall,
} from './agent-loop.fixture.ts'
import { AgentLoop } from './agent-loop.ts'
import type { ModelRequest } from './model-provider.ts'
import { projectStoppedTasks, TaskDelegation } from './task-delegation.ts'
import { projectOpenTasks, projectPendingCalls } from './thread-status.ts'
import { ThreadStore } from './thread-store.ts'
import type { ThreadStoreError } from './thread-store.ts'
import { messageInputId, taskInputId } from './worker-input-id.ts'
import { commitWorkerStop } from './worker-stop.ts'

const withDelegation = <A, E>(
  provider: ReturnType<typeof scriptedProvider>,
  program: Effect.Effect<A, E, AgentLoop | ThreadStore>,
  store?: string | Layer.Layer<ThreadStore, ThreadStoreError>,
  taskLimit = 2,
) =>
  program.pipe(
    Effect.provide(
      loopLayer(provider.layer, [], store).pipe(Layer.provide(TaskDelegation.layer(taskLimit))),
    ),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

const answer = (text: string) => () => Stream.make(assistantText(text), responseEnded())

const calls =
  (...events: ReadonlyArray<() => ReturnType<typeof toolCall>>) =>
  () =>
    Stream.make(...events.map((event) => event()), responseEnded('ToolUse'))

const askFolder = () =>
  Stream.make(
    toolCall('ask', 'question', { questions: [{ question: 'Which folder?' }] }),
    responseEnded('ToolUse'),
  )

const startPair = Effect.gen(function* () {
  const loop = yield* AgentLoop
  const store = yield* ThreadStore

  yield* loop.submit(thread, 'Measure the project.', 'Interrupt')

  yield* loop.run(thread)

  const [files, tests] = projectPendingCalls(yield* store.read(thread))

  if (files?._tag !== 'TaskDelegated' || tests?._tag !== 'TaskDelegated') {
    throw new Error('Expected two delegated tasks.')
  }

  return { files: files.worker, tests: tests.worker }
})

const runTask = Effect.fnUntraced(function* (worker: ThreadId, call: string, text: string) {
  const loop = yield* AgentLoop

  yield* loop.submit(worker, text, 'Interrupt', taskInputId(ToolCallId.make(call)))

  yield* loop.run(worker)
})

const steer = Effect.fnUntraced(function* (text: string) {
  const loop = yield* AgentLoop
  const store = yield* ThreadStore
  const before = yield* store.read(thread)

  yield* loop.submit(thread, text, 'Interrupt')

  yield* loop.run(thread)

  return (yield* store.read(thread)).slice(before.length)
})

const resultOf = (request: ModelRequest, toolCallId: string) =>
  request.messages.find(
    (message) => message._tag === 'ToolResult' && message.toolCallId === toolCallId,
  )

const results = (events: ReadonlyArray<ThreadEvent>) =>
  events.filter(({ _tag }) => _tag === 'TaskFinished' || _tag === 'ToolCallFinished')

const stillWorking = (worker: ThreadId) =>
  `Worker ${worker} is still working. Do not message it. Its result will update automatically. Answer waiting workers now with message_worker, or ask the user first if needed. To stop or redirect it, call stop_worker. If you have nothing else to do, end your response, and its reply resumes you.`

const requested = (worker: ThreadId) =>
  `Stop requested for worker ${worker}. Its task is closed. The worker may still finish an operation that is already running, and it can share your working directory, so check the files before you rely on them. Call message_worker to give it a new task. It keeps its history.`

test('stops one worker in one batch with its unfinished text while the sibling keeps running', async () => {
  const streaming = Deferred.makeUnsafe<void>()
  let files = ThreadId.make('unknown')

  const provider = scriptedProvider([
    delegatePair,
    () =>
      Stream.make(
        assistantText('Counted two files so far.'),
        toolCall('exec', 'look', { code: 'text(1)' }),
        responseEnded('ToolUse'),
      ),
    () => hold(streaming),
    calls(() => toolCall('stop_worker', 'stop', { worker: files })),
    answer('Waiting for the tests.'),
  ])

  await withDelegation(
    provider,
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const workers = yield* startPair

      files = workers.files

      const worker = yield* runTask(files, 'task-files', 'Count the files.').pipe(Effect.forkScoped)

      yield* Deferred.await(streaming)

      const added = yield* steer('Do not count the files.')

      expect(results(added)).toMatchObject([
        { _tag: 'TaskFinished', toolCallId: 'task-files' },
        { _tag: 'ToolCallFinished', toolCallId: 'task-files', outcome: { _tag: 'Cancelled' } },
        {
          _tag: 'ToolCallFinished',
          toolCallId: 'stop',
          outcome: {
            _tag: 'Completed',
            content: `${requested(files)}\n\nUnfinished last message of the worker:\n\nCounted two files so far.`,
          },
        },
      ])

      const finished = added.findIndex(({ _tag }) => _tag === 'TaskFinished')

      expect(added.slice(finished, finished + 3)).toEqual(results(added))

      expect(resultOf(provider.requestAt(4), 'task-tests')).toMatchObject({
        outcome: { _tag: 'Completed', content: stillWorking(workers.tests) },
      })

      expect(provider.requestAt(4).messages.some(({ _tag }) => _tag === 'RunNote')).toBe(false)

      yield* loop.cancel(files)

      yield* Fiber.join(worker)
    }).pipe(Effect.scoped),
  )
})

test('closes a task that waits for an answer and reports its worker as stopped', async () => {
  let files = ThreadId.make('unknown')

  const provider = scriptedProvider([
    delegatePair,
    askFolder,
    calls(() => toolCall('stop_worker', 'stop', { worker: files })),
    answer('Waiting for the tests.'),
  ])

  await withDelegation(
    provider,
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      files = (yield* startPair).files

      yield* runTask(files, 'task-files', 'Count the files.')

      yield* loop.run(thread)

      const events = yield* store.read(thread)

      expect(projectOpenTasks(events)).toMatchObject([{ task: { toolCallId: 'task-tests' } }])

      expect(projectStoppedTasks(events, provider.requestAt(0).runId)).toEqual([
        {
          worker: files,
          inputId: taskInputId(ToolCallId.make('task-files')),
          text: 'Count the files.',
        },
      ])

      expect(resultOf(provider.requestAt(3), 'stop')).toMatchObject({
        outcome: { content: `${requested(files)}\n\nIt wrote no message for this task.` },
      })
    }),
  )
})

const stopAfterReply = (
  streaming: Deferred.Deferred<void>,
  finished: Deferred.Deferred<void>,
  events: () => ReturnType<ReturnType<typeof calls>>,
) =>
  Stream.fromEffect(signal(streaming).pipe(Effect.andThen(Deferred.await(finished)))).pipe(
    Stream.drain,
    Stream.concat(Stream.suspend(events)),
  )

const finishDuringResponse = Effect.fnUntraced(function* (
  streaming: Deferred.Deferred<void>,
  finished: Deferred.Deferred<void>,
  files: ThreadId,
  input: string,
) {
  const coordinator = yield* steer(input).pipe(Effect.forkScoped)

  yield* Deferred.await(streaming)

  yield* runTask(files, 'task-files', 'Count the files.')

  yield* signal(finished)

  return yield* Fiber.join(coordinator)
})

const finishedResult = (worker: ThreadId) => ({
  outcome: { _tag: 'Completed', content: `Worker ${worker} finished:\n\nSeven files.` },
})

const alreadyFinished = (worker: ThreadId) =>
  `Worker ${worker} had already finished, so nothing was stopped. Its result will arrive at the original call.`

test('delivers the real reply of a worker that finished before the stop after the response ends', async () => {
  const streaming = Deferred.makeUnsafe<void>()
  const finished = Deferred.makeUnsafe<void>()
  let files = ThreadId.make('unknown')

  const provider = scriptedProvider([
    delegatePair,
    () =>
      stopAfterReply(
        streaming,
        finished,
        calls(() => toolCall('stop_worker', 'stop', { worker: files })),
      ),
    answer('Seven files.'),
    answer('Waiting for the tests.'),
  ])

  await withDelegation(
    provider,
    Effect.gen(function* () {
      const store = yield* ThreadStore

      files = (yield* startPair).files

      const added = yield* finishDuringResponse(streaming, finished, files, 'Stop counting.')

      expect(results(added)).toMatchObject([
        {
          _tag: 'ToolCallFinished',
          toolCallId: 'stop',
          outcome: { _tag: 'Completed', content: alreadyFinished(files) },
        },
        { _tag: 'TaskFinished', toolCallId: 'task-files' },
        { _tag: 'ToolCallFinished', toolCallId: 'task-files', ...finishedResult(files) },
      ])

      expect(resultOf(provider.requestAt(3), 'task-files')).toMatchObject(finishedResult(files))

      expect(projectStoppedTasks(yield* store.read(thread), provider.requestAt(0).runId)).toEqual(
        [],
      )
    }).pipe(Effect.scoped),
  )
})

test('resumes for a finished worker after a stop in a response that delegates again', async () => {
  const streaming = Deferred.makeUnsafe<void>()
  const finished = Deferred.makeUnsafe<void>()
  let files = ThreadId.make('unknown')

  const provider = scriptedProvider([
    delegatePair,
    () =>
      stopAfterReply(
        streaming,
        finished,
        calls(
          () => toolCall('stop_worker', 'stop', { worker: files }),
          () => toolCall('message_worker', 'again', { worker: files, text: 'Count again.' }),
          () => toolCall('delegate', 'extra', { task: 'Count the lines.' }),
        ),
      ),
    answer('Seven files.'),
    answer('Waiting for the others.'),
  ])

  await withDelegation(
    provider,
    Effect.gen(function* () {
      const loop = yield* AgentLoop

      files = (yield* startPair).files

      yield* finishDuringResponse(streaming, finished, files, 'Stop counting.')

      expect(provider.requests).toHaveLength(3)

      yield* loop.run(thread)

      expect(provider.requests).toHaveLength(4)
      expect(resultOf(provider.requestAt(3), 'task-files')).toMatchObject(finishedResult(files))

      expect(resultOf(provider.requestAt(3), 'again')).toMatchObject({
        outcome: {
          _tag: 'Failed',
          message:
            'A worker takes one message at a time. Send the next message after this one returns.',
        },
      })
    }).pipe(Effect.scoped),
    undefined,
    4,
  )
})

test('keeps the result of a finished worker through a compaction that held its call', async () => {
  const streaming = Deferred.makeUnsafe<void>()
  const finished = Deferred.makeUnsafe<void>()
  let files = ThreadId.make('unknown')

  const provider = scriptedProvider([
    calls(() => toolCall('delegate', 'task-files', { task: 'Count the files.' })),
    answer('This report is long. '.repeat(200)),
    () =>
      stopAfterReply(
        streaming,
        finished,
        calls(() => toolCall('stop_worker', 'stop', { worker: files })),
      ),
    answer('Seven files.'),
    answer('There are seven files.'),
  ])

  await withDelegation(
    provider,
    Effect.gen(function* () {
      const store = yield* ThreadStore

      const loop = yield* AgentLoop

      yield* loop.submit(thread, 'Measure the project.', 'Interrupt')

      yield* loop.run(thread)

      const [pending] = projectPendingCalls(yield* store.read(thread))

      files = pending?.worker ?? files

      yield* steer('How far are you?')

      yield* finishDuringResponse(streaming, finished, files, 'Stop counting.')

      expect((yield* store.read(thread)).map(({ _tag }) => _tag)).toContain('HistoryCompacted')
      expect(resultOf(provider.requestAt(4), 'task-files')).toMatchObject(finishedResult(files))
    }).pipe(Effect.scoped),
  )
})

const stopWriteHeld = (
  writing: Deferred.Deferred<void>,
  write: Deferred.Deferred<void>,
  cancelled: () => void,
) => {
  let held = false

  return Layer.effect(
    ThreadStore,
    Effect.map(ThreadStore, (store) =>
      ThreadStore.of({
        ...store,
        appendBatch: (threadId, events, outputs) => {
          const has = (tag: string) => events.some(({ _tag }) => _tag === tag)
          const append = store.appendBatch(threadId, events, outputs)

          if (has('RunCancelled')) {
            cancelled()
          }

          if (held || !has('TaskFinished')) {
            return append
          }

          held = true

          return Effect.uninterruptible(
            signal(writing).pipe(Effect.andThen(Deferred.await(write)), Effect.andThen(append)),
          )
        },
      }),
    ),
  ).pipe(Layer.provide(ThreadStore.sqlite(':memory:')))
}

test('cancels only after a stop that is between its history read and its write', async () => {
  const writing = Deferred.makeUnsafe<void>()
  const write = Deferred.makeUnsafe<void>()
  let files = ThreadId.make('unknown')
  let cancelled = false

  const provider = scriptedProvider([
    delegatePair,
    calls(() => toolCall('stop_worker', 'stop', { worker: files })),
  ])

  await withDelegation(
    provider,
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      files = (yield* startPair).files

      const coordinator = yield* steer('Stop counting.').pipe(Effect.forkScoped)

      yield* Deferred.await(writing)

      const cancel = yield* loop.cancel(thread).pipe(Effect.forkScoped({ startImmediately: true }))

      yield* Effect.yieldNow.pipe(Effect.repeat({ until: () => cancelled, times: 100 }))

      yield* signal(write)

      yield* Fiber.join(cancel)

      yield* Fiber.join(coordinator)

      const events = yield* store.read(thread)

      const ids = (tag: 'TaskFinished' | 'ToolCallFinished') =>
        events.flatMap((event) => (event._tag === tag ? [String(event.toolCallId)] : [])).sort()

      expect(events.map(({ _tag }) => _tag)).toContain('RunCancelled')
      expect(ids('TaskFinished')).toEqual(['task-files', 'task-tests'])
      expect(ids('ToolCallFinished')).toEqual(['stop', 'task-files', 'task-tests'])
    }).pipe(Effect.scoped),
    stopWriteHeld(writing, write, () => {
      cancelled = true
    }),
  )
})

test('reports no message for a new task that its worker has not taken, not the last report', async () => {
  let files = ThreadId.make('unknown')

  const provider = scriptedProvider([
    delegatePair,
    answer('Seven files.'),
    answer('Waiting for the tests.'),
    calls(() => toolCall('message_worker', 'again', { worker: files, text: 'Count again.' })),
    calls(() => toolCall('stop_worker', 'stop', { worker: files })),
    answer('Waiting for the tests.'),
  ])

  await withDelegation(
    provider,
    Effect.gen(function* () {
      const loop = yield* AgentLoop

      files = (yield* startPair).files

      yield* runTask(files, 'task-files', 'Count the files.')

      yield* loop.run(thread)

      yield* steer('Count the files again.')

      const added = yield* steer('Never mind.')

      expect(results(added).at(-1)).toMatchObject({
        toolCallId: 'stop',
        outcome: { content: `${requested(files)}\n\nIt wrote no message for this task.` },
      })
    }).pipe(Effect.scoped),
  )
})

test('gives a stopped worker a new task in the same response and frees its call slot', async () => {
  let files = ThreadId.make('unknown')

  const provider = scriptedProvider([
    delegatePair,
    calls(
      () => toolCall('stop_worker', 'stop', { worker: files }),
      () => toolCall('message_worker', 'redirect', { worker: files, text: 'Count the lines.' }),
    ),
  ])

  await withDelegation(
    provider,
    Effect.gen(function* () {
      const store = yield* ThreadStore

      files = (yield* startPair).files

      yield* steer('Count the lines, not the files.')

      expect(projectPendingCalls(yield* store.read(thread))).toMatchObject([
        { _tag: 'TaskDelegated', toolCallId: 'task-tests' },
        { _tag: 'TaskDelegated', toolCallId: 'redirect', worker: files, task: 'Count the lines.' },
      ])
    }),
  )
})

test('refuses a stop after work for the same worker in one response', async () => {
  let files = ThreadId.make('unknown')

  const provider = scriptedProvider([
    delegatePair,
    askFolder,
    calls(
      () => toolCall('message_worker', 'reply', { worker: files, text: 'src' }),
      () => toolCall('stop_worker', 'stop', { worker: files }),
    ),
  ])

  await withDelegation(
    provider,
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      files = (yield* startPair).files

      yield* runTask(files, 'task-files', 'Count the files.')

      yield* loop.run(thread)

      const events = yield* store.read(thread)

      expect(projectPendingCalls(events)).toMatchObject([
        { _tag: 'WorkerMessaged', toolCallId: 'reply', worker: files },
        { _tag: 'TaskDelegated', toolCallId: 'task-tests' },
      ])

      expect(events).toContainEqual(
        expect.objectContaining({
          _tag: 'ToolCallFinished',
          toolCallId: 'stop',
          outcome: {
            _tag: 'Failed',
            message:
              'This response already sends work to that worker. Stop it in a later response.',
          },
        }),
      )

      yield* loop.submit(files, 'src', 'Interrupt', messageInputId(ToolCallId.make('reply')))
    }),
  )
})

test('refuses to stop an unknown worker or a worker without an open task', async () => {
  let files = ThreadId.make('unknown')

  const provider = scriptedProvider([
    delegatePair,
    calls(
      () => toolCall('stop_worker', 'first', { worker: files }),
      () => toolCall('stop_worker', 'second', { worker: files }),
      () => toolCall('stop_worker', 'stranger', { worker: 'stranger' }),
    ),
    answer('Waiting for the tests.'),
  ])

  await withDelegation(
    provider,
    Effect.gen(function* () {
      const store = yield* ThreadStore

      files = (yield* startPair).files

      yield* steer('Stop counting the files.')

      const events = yield* store.read(thread)

      expect(events.filter(({ _tag }) => _tag === 'TaskFinished')).toHaveLength(1)

      expect(resultOf(provider.requestAt(2), 'second')).toMatchObject({
        outcome: {
          _tag: 'Failed',
          message: `Worker ${files} has no open task, so nothing was stopped. Call message_worker to give it a new task.`,
        },
      })

      expect(resultOf(provider.requestAt(2), 'stranger')).toMatchObject({
        outcome: {
          _tag: 'Failed',
          message:
            'No worker has the ID stranger. Use the worker ID from a delegate or message_worker result, or from a worker that the user mentions.',
        },
      })
    }),
  )
})

test('records a stop after a cancellation as cancelled and closes no task', async () => {
  const provider = scriptedProvider([delegatePair])

  await withDelegation(
    provider,
    Effect.gen(function* () {
      const store = yield* ThreadStore
      const { files } = yield* startPair
      const before = yield* store.read(thread)
      const cancel = Deferred.makeUnsafe<void>()

      yield* signal(cancel)

      yield* commitWorkerStop(store, Effect.succeed, {
        threadId: thread,
        runId: provider.requestAt(0).runId,
        toolCallId: ToolCallId.make('stop'),
        worker: files,
        cancel,
      })

      expect((yield* store.read(thread)).slice(before.length)).toMatchObject([
        { _tag: 'ToolCallFinished', toolCallId: 'stop', outcome: { _tag: 'Cancelled' } },
      ])
    }),
  )
})

test('leaves the task open when its worker finishes between the stop read and its write', async () => {
  let files = ThreadId.make('unknown')
  const provider = scriptedProvider([delegatePair, answer('Seven files.')])

  await withDelegation(
    provider,
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      files = (yield* startPair).files

      const before = yield* store.read(thread)
      let finished = false

      const finish = runTask(files, 'task-files', 'Count the files.').pipe(
        Effect.provideService(AgentLoop, loop),
        Effect.provideService(ThreadStore, store),
        Effect.orDie,
      )

      const racing = ThreadStore.of({
        ...store,
        appendBatch: (...batch) => {
          if (finished) {
            return store.appendBatch(...batch)
          }

          finished = true

          return Effect.andThen(finish, store.appendBatch(...batch))
        },
      })

      yield* commitWorkerStop(racing, Effect.succeed, {
        threadId: thread,
        runId: provider.requestAt(0).runId,
        toolCallId: ToolCallId.make('stop'),
        worker: files,
        cancel: Deferred.makeUnsafe<void>(),
      })

      expect((yield* store.read(thread)).slice(before.length)).toMatchObject([
        {
          _tag: 'ToolCallFinished',
          toolCallId: 'stop',
          outcome: { _tag: 'Completed', content: alreadyFinished(files) },
        },
      ])

      expect(projectPendingCalls(yield* store.read(thread))).toMatchObject([
        { toolCallId: 'task-files' },
        { toolCallId: 'task-tests' },
      ])
    }),
  )
})

test('saves nothing of a stop when the database rejects its result', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'harness-stop-'))

  const database = join(directory, 'threads.sqlite')
  const provider = scriptedProvider([delegatePair])

  try {
    await withDelegation(
      provider,
      Effect.gen(function* () {
        const store = yield* ThreadStore
        const { files } = yield* startPair
        const before = yield* store.read(thread)

        yield* Effect.sync(() => {
          const db = new Database(database)

          db.run(`CREATE TRIGGER reject_stop_result BEFORE INSERT ON thread_events
            WHEN json_extract(NEW.payload, '$.toolCallId') = 'stop'
            BEGIN SELECT RAISE(ABORT, 'rejected'); END`)

          db.close()
        })

        yield* Effect.flip(
          commitWorkerStop(store, Effect.succeed, {
            threadId: thread,
            runId: provider.requestAt(0).runId,
            toolCallId: ToolCallId.make('stop'),
            worker: files,
            cancel: Deferred.makeUnsafe<void>(),
          }),
        )

        expect(yield* store.read(thread)).toEqual(before)
      }),
      database,
    )
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('keeps a stop and discards its redirect when an input interrupts the response', async () => {
  const holding = Deferred.makeUnsafe<void>()
  let files = ThreadId.make('unknown')

  const provider = scriptedProvider([
    delegatePair,
    () =>
      Stream.make(
        toolCall('stop_worker', 'stop', { worker: files }),
        toolCall('message_worker', 'redirect', { worker: files, text: 'Count the tests.' }),
      ).pipe(Stream.concat(hold(holding))),
    answer('Waiting for the tests.'),
  ])

  await withDelegation(
    provider,
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      files = (yield* startPair).files

      const coordinator = yield* steer('Count something else.').pipe(Effect.forkScoped)

      yield* Deferred.await(holding)

      yield* loop.submit(thread, 'Never mind.', 'Interrupt')

      yield* Fiber.join(coordinator)

      const events = yield* store.read(thread)

      expect(projectOpenTasks(events).map(({ task }) => task.toolCallId)).toEqual([
        ToolCallId.make('task-tests'),
      ])

      expect(
        events.flatMap((event) =>
          event._tag === 'ToolCallFinished' && event.toolCallId === 'redirect'
            ? [event.outcome._tag]
            : [],
        ),
      ).toEqual(['Cancelled'])
    }).pipe(Effect.scoped),
  )
})

test('keeps a stop that an input interrupts, without a notice for the stopped call', async () => {
  const holding = Deferred.makeUnsafe<void>()
  let files = ThreadId.make('unknown')

  const provider = scriptedProvider([
    delegatePair,
    () =>
      Stream.make(toolCall('stop_worker', 'stop', { worker: files })).pipe(
        Stream.concat(hold(holding)),
      ),
    answer('Waiting for the tests.'),
  ])

  await withDelegation(
    provider,
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      files = (yield* startPair).files

      const coordinator = yield* steer('Stop counting the files.').pipe(Effect.forkScoped)

      yield* Deferred.await(holding)

      yield* loop.submit(thread, 'Keep the tests.', 'Interrupt')

      yield* Fiber.join(coordinator)

      expect(projectPendingCalls(yield* store.read(thread))).toMatchObject([
        { toolCallId: 'task-tests' },
      ])

      expect(provider.requestAt(2).messages.some(({ _tag }) => _tag === 'RunNote')).toBe(false)
    }).pipe(Effect.scoped),
  )
})

test('resumes a parked run for user input but not for a follow-up', async () => {
  const provider = scriptedProvider([delegatePair, answer('Both are still running.'), stop])

  await withDelegation(
    provider,
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore
      const workers = yield* startPair
      const parked = yield* store.read(thread)

      yield* loop.submit(thread, 'The workers reported.', 'FollowUp')

      yield* loop.run(thread)

      expect(provider.requests).toHaveLength(1)
      expect(yield* store.read(thread)).toHaveLength(parked.length + 1)

      yield* steer('How far are you?')

      expect(provider.requests).toHaveLength(2)
      expect(provider.requestAt(1).runId).toBe(provider.requestAt(0).runId)

      expect(resultOf(provider.requestAt(1), 'task-files')).toMatchObject({
        outcome: { content: stillWorking(workers.files) },
      })

      expect(provider.requestAt(1).messages.at(-1)).toMatchObject({
        _tag: 'UserMessage',
        text: 'How far are you?',
      })

      const settled = yield* store.read(thread)

      yield* loop.run(thread)

      expect(provider.requests).toHaveLength(2)
      expect(yield* store.read(thread)).toEqual(settled)
    }),
  )
})

test('does not wake again for a reply that the run has seen, also after a restart', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'harness-worker-stop-'))

  const filename = join(directory, 'threads.sqlite')

  const provider = scriptedProvider([
    delegatePair,
    answer('Seven files.'),
    answer('Waiting for the tests.'),
  ])

  try {
    await withDelegation(
      provider,
      Effect.gen(function* () {
        const loop = yield* AgentLoop
        const { files } = yield* startPair

        yield* runTask(files, 'task-files', 'Count the files.')

        yield* loop.run(thread)

        yield* loop.run(thread)
      }),
      filename,
    )

    expect(provider.requests).toHaveLength(3)

    await withDelegation(
      provider,
      Effect.gen(function* () {
        const loop = yield* AgentLoop
        const store = yield* ThreadStore
        const restarted = yield* store.read(thread)

        yield* loop.run(thread)

        expect(yield* store.read(thread)).toEqual(restarted)
        expect(projectPendingCalls(restarted)).toMatchObject([{ toolCallId: 'task-tests' }])
      }),
      filename,
    )

    expect(provider.requests).toHaveLength(3)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
