import { expect, test } from 'bun:test'

import { threadDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import {
  makeThreadAuthority,
  readStoredThread,
  ThreadCatalog,
  threadCatalogLayer,
} from '@harness/thread-runtime/thread-runtime'
import { Effect, Scheduler } from 'effect'
import { TestClock } from 'effect/testing'

import { makeDelegatedTasks } from './delegated-tasks.ts'
import { pollUntil, run, threadProject } from './scenario.test-utils.ts'
import { savedEvents } from './thread-attempt.ts'
import { makeThreadCancellation } from './thread-cancellation.ts'

const runId = RunId.make('parked-run')
const workerRun = RunId.make('worker-run')
const responseId = ResponseId.make('worker-response')
const question = ToolCallId.make('question')

const callsOf = (coordinator: string) =>
  Array.from({ length: 124 }, (_, index) => ({
    toolCallId: ToolCallId.make(`${coordinator}-${index}`),
    worker: ThreadId.make(`${coordinator}-worker-${index}`),
    task: 'Read one file.',
  }))

type Call = ReturnType<typeof callsOf>[number]

const accepted = (inputId: InputId, run: RunId, text: string): ReadonlyArray<ThreadEventData> => [
  { _tag: 'InputQueued', attachments: [], mentions: [], inputId, text, delivery: 'Interrupt' },
  { _tag: 'InputAccepted', runId: run, inputId },
]

const started = ({ toolCallId, task }: Call) =>
  accepted(InputId.make(`task:${toolCallId}`), workerRun, task)

const asked = (call: Call): ReadonlyArray<ThreadEventData> => [
  ...started(call),
  {
    _tag: 'ItemCompleted',
    runId: workerRun,
    responseId,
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
    responseId,
    model: 'stub',
    usage: { input: 30, output: 18, cacheRead: 0, cacheWrite: 0 },
    promptCharacters: 411,
  },
  {
    _tag: 'QuestionAsked',
    runId: workerRun,
    toolCallId: question,
    questions: [{ question: 'Which file?', field: 'ShortText', options: [] }],
  },
]

const delegated = (calls: ReadonlyArray<Call>): ReadonlyArray<ThreadEventData> => [
  ...accepted(InputId.make('start'), runId, 'Split the work.'),
  ...calls.map((call) => ({ _tag: 'TaskDelegated' as const, runId, ...call })),
]

const answered = ({ toolCallId, worker }: Call): ReadonlyArray<ThreadEventData> => [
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
    outcome: { _tag: 'Completed', content: 'Which file?' },
  },
  {
    _tag: 'WorkerMessaged',
    runId,
    toolCallId: ToolCallId.make(`answer-${toolCallId}`),
    worker,
    text: 'The README.',
  },
]

const saveThreads = (
  database: string,
  coordinator: ThreadId,
  history: ReadonlyArray<ThreadEventData>,
  workers: ReadonlyArray<readonly [ThreadId, ReadonlyArray<ThreadEventData>]>,
) =>
  Effect.gen(function* () {
    const catalog = yield* ThreadCatalog
    const store = yield* ThreadStore

    yield* store.appendBatch(coordinator, history)

    yield* Effect.forEach(
      workers,
      ([worker, events]) =>
        Effect.andThen(
          catalog.prepareWorker(worker, coordinator),
          store.appendBatch(worker, events),
        ),
      { concurrency: 16, discard: true },
    )
  }).pipe(
    Effect.provide([threadCatalogLayer(database), ThreadStore.sqlite(database)]),
    Effect.provide(threadDatabaseWorkers(database)),
  )

const execution = {
  attemptOf: () => undefined,
  checkouts: {
    place: () => Effect.die('unexpected isolated worker'),
    begin: () => Effect.die('unexpected isolated worker'),
    settle: () => Effect.void,
    recover: Effect.void,
  },
  submit: ({ inputId }: { readonly inputId: InputId }) => Effect.succeed(inputId),
  resume: () => Effect.void,
  cancel: () => Effect.succeedNone,
  cancelInput: () => Effect.succeedNone,
  withdrawInput: () => Effect.void,
  isRunning: () => false,
}

test('stops every worker of two full coordinators before their cancels return', () =>
  run(
    Effect.gen(function* () {
      const { database, cwd, id } = yield* threadProject

      const other = yield* Effect.flatMap(ThreadCatalog, ({ create }) =>
        create({ cwd, systemPrompt: '', model: 'stub', thinking: 'low', speed: 'standard' }),
      ).pipe(Effect.provide(threadCatalogLayer(database)))

      const coordinators = [
        { thread: id, calls: callsOf('first') },
        { thread: other, calls: callsOf('second') },
      ]

      for (const { thread, calls } of coordinators) {
        yield* saveThreads(
          database,
          thread,
          delegated(calls),
          calls.map((call) => [call.worker, started(call)]),
        )
      }

      const authority = yield* makeThreadAuthority

      const cancellation = makeThreadCancellation({
        database,
        read: (thread) => readStoredThread(database, thread),
        authority,
        owner: () => undefined,
        pausedInbox: () => undefined,
        isRunning: () => false,
        ownershipChanged: () => undefined,
      })

      yield* Effect.gen(function* () {
        const tasks = yield* makeDelegatedTasks(database, threadCatalogLayer(database), {
          ...execution,
          cancel: cancellation.cancelRun,
          cancelInput: cancellation.cancelInput,
          withdrawInput: cancellation.withdrawInput,
        })

        yield* Effect.forEach(coordinators, ({ thread }) => tasks.cancel(thread, runId), {
          concurrency: 'unbounded',
        })
      }).pipe(Effect.scoped, Effect.provide(threadDatabaseWorkers(database)))

      const running: Array<ThreadId> = []

      for (const { worker } of coordinators.flatMap(({ calls }) => calls)) {
        const last = (yield* savedEvents(database, worker)).at(-1)

        if (last?._tag !== 'RunCancelled') {
          running.push(worker)
        }
      }

      expect(running).toEqual([])
    }),
  ))

test('delivers every message of a full coordinator before the next retry', () =>
  run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject
      const calls = callsOf('first')
      const submitted = new Set<ThreadId>()

      yield* saveThreads(
        database,
        id,
        [...delegated(calls), ...calls.flatMap(answered)],
        calls.map((call) => [call.worker, asked(call)]),
      )

      yield* Effect.gen(function* () {
        const tasks = yield* makeDelegatedTasks(database, threadCatalogLayer(database), {
          ...execution,
          submit: ({ id: worker, inputId }) =>
            Effect.sync(() => {
              submitted.add(worker)

              return inputId
            }),
        })

        yield* Effect.forkScoped(tasks.watch)

        yield* TestClock.withLive(
          pollUntil(
            Effect.sync(() => submitted.size),
            (count) => count === calls.length,
          ).pipe(Effect.timeoutOption('5 seconds')),
        )
      }).pipe(
        Effect.scoped,
        Effect.provide(threadDatabaseWorkers(database)),
        Effect.provideService(Scheduler.PreventSchedulerYield, true),
      )

      expect(calls.filter(({ worker }) => !submitted.has(worker))).toEqual([])
    }).pipe(Effect.provide(TestClock.layer())),
  ))
