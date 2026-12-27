import { expect, test } from 'bun:test'

import { threadDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { ThreadCatalog, threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Effect, Option } from 'effect'

import { makeDelegatedTasks } from './delegated-tasks.ts'
import { run, threadProject } from './scenario.test-utils.ts'
import { savedEvents } from './thread-attempt.ts'

const runId = RunId.make('parked-run')
const start = InputId.make('start')

const calls = Array.from({ length: 124 }, (_, index) => ({
  toolCallId: ToolCallId.make(`task-${index}`),
  worker: ThreadId.make(`worker-${index}`),
  task: `Task ${index}.`,
}))

const everyWorker = calls.map(({ worker }) => worker).toSorted()

const queued = (inputId: InputId, text: string): ThreadEventData => ({
  _tag: 'InputQueued',
  attachments: [],
  mentions: [],
  inputId,
  text,
  delivery: 'Interrupt',
})

const parked: ReadonlyArray<ThreadEventData> = [
  queued(start, 'Split the work.'),
  { _tag: 'InputAccepted', runId, inputId: start },
  ...calls.map((call) => ({ _tag: 'TaskDelegated' as const, runId, ...call })),
]

const cancelled: ReadonlyArray<ThreadEventData> = [
  ...calls.flatMap(({ toolCallId }): ReadonlyArray<ThreadEventData> => [
    { _tag: 'TaskFinished', runId, toolCallId },
    { _tag: 'ToolCallFinished', runId, toolCallId, outcome: { _tag: 'Cancelled' } },
  ]),
  { _tag: 'RunCancelled', runId },
]

const savedCalls = (
  workerHistory: (call: (typeof calls)[number]) => ReadonlyArray<ThreadEventData>,
) =>
  Effect.gen(function* () {
    const { database, id } = yield* threadProject

    yield* Effect.gen(function* () {
      const catalog = yield* ThreadCatalog
      const store = yield* ThreadStore

      yield* store.appendBatch(id, parked)

      for (const call of calls) {
        yield* catalog.prepareWorker(call.worker, id)

        yield* store.appendBatch(call.worker, workerHistory(call))
      }
    }).pipe(Effect.provide([threadCatalogLayer(database), ThreadStore.sqlite(database)]))

    return { database, id }
  })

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

test('stops every worker at the largest limit before a coordinator cancel returns', () =>
  run(
    Effect.gen(function* () {
      const { database, id } = yield* savedCalls(({ toolCallId, task }) => [
        queued(InputId.make(`task:${toolCallId}`), task),
      ])

      const stopped: Array<ThreadId> = []

      yield* Effect.gen(function* () {
        const tasks = yield* makeDelegatedTasks(database, threadCatalogLayer(database), {
          ...execution,
          cancel: () =>
            Effect.gen(function* () {
              yield* Effect.flatMap(ThreadStore, (store) => store.appendBatch(id, cancelled))

              return Option.some({ runId, events: yield* savedEvents(database, id) })
            }).pipe(Effect.provide(ThreadStore.sqlite(database)), Effect.orDie),
          withdrawInput: (worker) => Effect.sync(() => stopped.push(worker)),
        })

        yield* tasks.cancel(id, runId)
      }).pipe(Effect.scoped, Effect.provide(threadDatabaseWorkers(database)))

      expect(stopped.toSorted()).toEqual(everyWorker)
    }),
  ))
