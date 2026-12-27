import { expect, test } from 'bun:test'

import { AgentLoop } from '@harness/agent-loop/agent-loop'
import type { ModelRequest } from '@harness/agent-loop/model-provider'
import { ThreadStoreError } from '@harness/agent-loop/thread-store'
import { InputId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { ThreadSequence } from '@harness/contracts/thread-event'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Stream } from 'effect'

import {
  assistantText,
  delegatePair,
  hold,
  loopLayer,
  responseEnded,
  toolCall,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import {
  capture,
  pollUntil,
  resultOf,
  run,
  serve,
  submitWhenParked,
  teamProvider,
  threadProject,
} from './scenario.test-utils.ts'
import { savedEvents } from './thread-attempt.ts'
import { makeWorkerStops } from './worker-stops.ts'

const tags = (history: ReadonlyArray<ThreadEvent>, tag: ThreadEvent['_tag']) =>
  history.filter(({ _tag }) => _tag === tag)

const finished = (text: string) => () => Stream.make(assistantText(text), responseEnded())

test('stops only the named worker and runs its new task while the sibling keeps working', async () => {
  const files = Deferred.makeUnsafe<void>()
  const tests = Deferred.makeUnsafe<void>()
  const continued = Deferred.makeUnsafe<ModelRequest>()

  const provider: ReturnType<typeof teamProvider> = teamProvider(
    [
      delegatePair,
      () => {
        const worker = provider.worker('Count the files.')

        return Stream.make(
          toolCall('stop_worker', 'stop', { worker }),
          toolCall('message_worker', 'redirect', { worker, text: 'Count the lines.' }),
          responseEnded('ToolUse'),
        )
      },
      capture(continued),
    ],
    {
      'Count the files.': [() => hold(files)],
      'Count the tests.': [() => hold(tests)],
      'Count the lines.': [finished('Nine lines.')],
    },
  )

  const result = await run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject
      const execution = yield* serve(database, provider)

      yield* execution.submit({ id, inputId: InputId.make('measure'), text: 'Measure it.' })

      yield* Deferred.await(files)

      yield* Deferred.await(tests)

      yield* submitWhenParked(execution, {
        id,
        inputId: InputId.make('steer'),
        text: 'Count the lines, not the files.',
      })

      const last = yield* Deferred.await(continued)

      return {
        last,
        files: yield* savedEvents(database, provider.worker('Count the files.')),
        tests: yield* savedEvents(database, provider.worker('Count the tests.')),
      }
    }),
  )

  const worker = provider.worker('Count the lines.')

  expect(worker).toBe(provider.worker('Count the files.'))

  expect(resultOf(result.last, 'redirect')).toMatchObject({
    outcome: { _tag: 'Completed', content: `Worker ${worker} finished:\n\nNine lines.` },
  })

  expect(resultOf(result.last, 'task-tests')).toMatchObject({
    outcome: { content: expect.stringContaining('is still working.') },
  })

  expect(tags(result.files, 'RunCancelled')).toHaveLength(1)
  expect(result.files.at(-1)).toMatchObject({ _tag: 'RunEnded' })
  expect(tags(result.tests, 'RunCancelled')).toEqual([])
})

test('cancels the run of a stopped worker that waits for an answer', async () => {
  const tests = Deferred.makeUnsafe<void>()

  const provider: ReturnType<typeof teamProvider> = teamProvider(
    [
      delegatePair,
      () =>
        Stream.make(
          toolCall('stop_worker', 'stop', { worker: provider.worker('Count the files.') }),
          responseEnded('ToolUse'),
        ),
      finished('Waiting for the tests.'),
    ],
    {
      'Count the files.': [
        () =>
          Stream.make(
            toolCall('ask', 'question', { questions: [{ question: 'Which folder?' }] }),
            responseEnded('ToolUse'),
          ),
      ],
      'Count the tests.': [() => hold(tests)],
    },
  )

  const history = await run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject
      const execution = yield* serve(database, provider)

      yield* execution.submit({ id, inputId: InputId.make('measure'), text: 'Measure it.' })

      yield* Deferred.await(tests)

      return yield* pollUntil(
        Effect.suspend(() => savedEvents(database, provider.worker('Count the files.'))),
        (saved) => saved.at(-1)?._tag === 'RunCancelled',
      )
    }),
  )

  expect(tags(history, 'RunCancelled')).toHaveLength(1)
  expect(tags(history, 'QuestionAsked')).toHaveLength(1)
})

test('resumes a parked coordinator with input that was queued before a restart', async () => {
  const working = Deferred.makeUnsafe<void>()
  const continued = Deferred.makeUnsafe<ModelRequest>()

  const provider = teamProvider(
    [
      () =>
        Stream.make(
          toolCall('delegate', 'task-files', { task: 'Count the files.' }),
          responseEnded('ToolUse'),
        ),
      capture(continued),
    ],
    { 'Count the files.': [() => hold(working)] },
  )

  const last = await run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject

      yield* Effect.scoped(
        Effect.gen(function* () {
          const execution = yield* serve(database, provider)

          yield* execution.submit({ id, inputId: InputId.make('measure'), text: 'Measure it.' })

          yield* Deferred.await(working)

          yield* pollUntil(execution.activeRuns, (count) => count === 1)
        }),
      )

      yield* Effect.flatMap(AgentLoop, (loop) =>
        loop.submit(id, 'How far are you?', 'Interrupt'),
      ).pipe(Effect.scoped, Effect.provide(loopLayer(provider.layer, [], database)))

      expect(provider.turns).toHaveLength(1)

      yield* serve(database, provider)

      return yield* Deferred.await(continued)
    }),
  )

  expect(last.runId).toBe(provider.requestAt(0).runId)

  expect(last.messages.at(-1)).toMatchObject({ _tag: 'UserMessage', text: 'How far are you?' })

  expect(resultOf(last, 'task-files')).toMatchObject({
    outcome: { content: expect.stringContaining('is still working.') },
  })
})

const coordinatorId = ThreadId.make('coordinator')
const stoppedWorker = ThreadId.make('stopped')
const coordinatorRun = RunId.make('coordinator-run')

const saved = (data: ReadonlyArray<ThreadEventData>): ReadonlyArray<ThreadEvent> =>
  data.map((event, index) => ({
    ...event,
    sequence: ThreadSequence.make(index + 1),
    recordedAt: 0,
  }))

const coordinatorInput = InputId.make('measure')

const closed = (...calls: ReadonlyArray<string>) =>
  saved([
    {
      _tag: 'InputQueued',
      inputId: coordinatorInput,
      text: 'Measure.',
      delivery: 'Interrupt',
      attachments: [],
      mentions: [],
    },
    { _tag: 'InputAccepted', runId: coordinatorRun, inputId: coordinatorInput },
    ...calls.flatMap((call): ReadonlyArray<ThreadEventData> => {
      const toolCallId = ToolCallId.make(call)

      return [
        {
          _tag: 'TaskDelegated',
          runId: coordinatorRun,
          toolCallId,
          worker: stoppedWorker,
          task: call,
        },
        { _tag: 'TaskFinished', runId: coordinatorRun, toolCallId },
        {
          _tag: 'ToolCallFinished',
          runId: coordinatorRun,
          toolCallId,
          outcome: { _tag: 'Cancelled' },
        },
      ]
    }),
  ])

const taskInput = (call: string) => InputId.make(`task:${call}`)

const running = saved([
  {
    _tag: 'InputQueued',
    inputId: taskInput('a'),
    text: 'a',
    delivery: 'Interrupt',
    attachments: [],
    mentions: [],
  },
  { _tag: 'InputAccepted', runId: RunId.make('worker-run'), inputId: taskInput('a') },
])

const stopRecords = ({ worker = running, readable = true } = {}) => {
  const state = { coordinator: closed('a'), reads: 0 }

  const stops = makeWorkerStops(
    {
      cancel: () => Effect.fail(new WorkspaceError({ reason: 'Unavailable' })),
      withdrawInput: () => Effect.void,
      checkouts: { settle: () => Effect.void },
    },
    (id) => {
      if (id === coordinatorId) {
        return Effect.succeed(state.coordinator)
      }

      state.reads += 1

      return readable
        ? Effect.succeed(worker)
        : Effect.fail(new ThreadStoreError({ operation: 'read', cause: 'unreadable' }))
    },
  )

  const close = (call: string) =>
    stops.stopClosedTask(
      stoppedWorker,
      { coordinator: coordinatorId, reason: 'Closed', task: taskInput(call) },
      state.coordinator,
    )

  const retry = Effect.suspend(() => {
    const stop = stops.pending(stoppedWorker)

    return stop ? stops.stopWorker(stoppedWorker, stop) : Effect.void
  })

  const queued = () => {
    const stop = stops.pending(stoppedWorker)

    return stop && { task: stop.task, failures: stop.failures }
  }

  return { state, stops, close, retry, queued }
}

test('reads the worker of a cleaned up closed task once, until a later task closes', () =>
  Effect.gen(function* () {
    const { state, close } = stopRecords({ worker: [] })

    yield* close('a')

    yield* close('a')

    expect(state.reads).toBe(1)

    state.coordinator = closed('a', 'b')

    yield* close('b')

    expect(state.reads).toBe(2)
  }).pipe(Effect.runPromise))

test('starts the stop of a later task at once while an earlier one still retries', () =>
  Effect.gen(function* () {
    const { state, close, queued } = stopRecords()

    yield* close('a')

    yield* close('a')

    state.coordinator = closed('a', 'b')

    yield* close('b')

    expect({ reads: state.reads, queued: queued() }).toMatchObject({
      reads: 2,
      queued: { task: taskInput('b'), failures: 1 },
    })
  }).pipe(Effect.runPromise))

test('counts a retry against the task that closed last, not the task that queued it', () =>
  Effect.gen(function* () {
    const { state, close, retry, queued } = stopRecords()

    yield* close('a')

    yield* retry

    expect(queued()).toEqual({ task: taskInput('a'), failures: 2 })

    state.coordinator = closed('a', 'b')

    yield* retry

    expect(queued()).toEqual({ task: taskInput('b'), failures: 1 })
  }).pipe(Effect.runPromise))

test('keeps the spent budget of a recovery whose worker cannot be read', () =>
  Effect.gen(function* () {
    const { state, stops, close, retry, queued } = stopRecords({ readable: false })

    yield* stops.stopWorker(stoppedWorker, { coordinator: coordinatorId, reason: 'Recovery' })

    yield* retry.pipe(Effect.repeat({ times: 12 }))

    yield* close('a')

    expect({ reads: state.reads, queued: queued() }).toEqual({ reads: 10, queued: undefined })
  }).pipe(Effect.runPromise))

test('stops a paused run that recovery left once its closed task is scanned', () =>
  Effect.gen(function* () {
    const paused = saved([
      ...running,
      {
        _tag: 'RunPaused',
        runId: RunId.make('worker-run'),
        reason: 'ProviderFailed',
        message: 'Failed.',
      },
    ])

    const { state, stops, close, queued } = stopRecords({ worker: paused })

    yield* stops.stopWorker(stoppedWorker, { coordinator: coordinatorId, reason: 'Recovery' })

    yield* close('a')

    expect({ reads: state.reads, queued: queued() }).toEqual({
      reads: 2,
      queued: { task: taskInput('a'), failures: 1 },
    })
  }).pipe(Effect.runPromise))

test('keeps stopping workers while earlier worktree snapshots are still held', () =>
  run(
    Effect.gen(function* () {
      const workers = Array.from({ length: 33 }, (_, index) => ThreadId.make(`worker-${index}`))
      const settling = new Set<ThreadId>()
      const all = yield* Deferred.make<void>()

      const stops = makeWorkerStops(
        {
          checkouts: {
            settle: (_, worker) =>
              Effect.suspend(() => {
                settling.add(worker)

                return settling.size === workers.length
                  ? Effect.asVoid(Deferred.succeed(all, undefined))
                  : Effect.never
              }),
          },
          cancel: () => Effect.succeedNone,
          withdrawInput: () => Effect.void,
        },
        () => Effect.succeed([]),
      )

      yield* Effect.forEach(
        workers,
        (worker) =>
          stops.stopWorker(worker, {
            coordinator: ThreadId.make('coordinator'),
            reason: 'Recovery',
          }),
        { concurrency: 'unbounded', discard: true },
      ).pipe(Effect.forkScoped)

      yield* Deferred.await(all).pipe(Effect.timeoutOption('2 seconds'))

      expect(workers.filter((worker) => !settling.has(worker))).toEqual([])
    }),
  ))
