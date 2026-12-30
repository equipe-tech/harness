import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEventData, ThreadOrigin } from '@harness/contracts/thread-event'
import { Deferred, Effect } from 'effect'
import { TestClock } from 'effect/testing'

import { hold, scriptedProvider } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { makeInterruptedRuns } from './interrupted-runs.ts'
import { makeCanResume } from './parked-resumption.ts'
import { run, serve, threadProject } from './scenario.test-utils.ts'

const runId = RunId.make('open')

const toolCallId = ToolCallId.make('call')

const accepted = (name: string, origin?: ThreadOrigin): ReadonlyArray<ThreadEventData> => {
  const inputId = InputId.make(name)

  return [
    {
      _tag: 'InputQueued',
      inputId,
      text: 'Work',
      delivery: 'Interrupt',
      attachments: [],
      mentions: [],
      ...(origin && { origin }),
    },
    { _tag: 'InputAccepted', inputId, runId },
  ]
}

const fixture = Effect.gen(function* () {
  const { database, directory, id } = yield* threadProject

  const append = (events: ReadonlyArray<ThreadEventData>) =>
    Effect.flatMap(ThreadStore, (store) => store.appendBatch(id, events)).pipe(
      Effect.provide(ThreadStore.sqlite(database)),
    )

  const start = (end: 'Crash' | 'Quit' = 'Crash') =>
    Effect.scoped(
      Effect.gen(function* () {
        const requested = yield* Deferred.make<void>()
        const runs = yield* makeInterruptedRuns(database, () => end === 'Quit')
        const provider = scriptedProvider([() => hold(requested)])
        const execution = yield* serve(database, provider, directory)

        yield* runs.resume(execution)

        if (!execution.agentBusy(id)) {
          return 'Left open'
        }

        yield* Deferred.await(requested)

        return provider.requestAt(0).runId
      }),
    )

  const observe = (quits = false, meanwhile: ReturnType<typeof append> | undefined = undefined) =>
    Effect.scoped(
      Effect.gen(function* () {
        const runs = yield* makeInterruptedRuns(database, () => quits)
        const continued: Array<string> = []

        if (meanwhile) {
          yield* meanwhile
        }

        yield* runs.resume({
          agentBusy: () => false,
          continueRun: (thread) => Effect.sync(() => continued.push(thread)),
        })

        using db = new Database(database, { readonly: true })

        return {
          continued: continued.length,
          attempts: db.query('SELECT attempts FROM thread_run_resumes').values().flat(),
          mayWake: yield* makeCanResume(database, runs.held)(id, {
            resumable: true,
            noticed: false,
            parked: false,
          }),
        }
      }),
    )

  return { append, start, observe }
})

const timed = <A, E>(program: Parameters<typeof run<A, E>>[0]) =>
  run(program.pipe(Effect.provide(TestClock.layer())))

test('continues the open run after a crash, five times at most until the user sends more', () =>
  timed(
    Effect.gen(function* () {
      const { append, start } = yield* fixture

      yield* append(accepted('first'))

      const starts = yield* Effect.forEach([1, 2, 3, 4, 5, 6], () => start())

      expect(starts).toEqual([...Array.from({ length: 5 }, () => runId), 'Left open'])

      yield* append(accepted('second'))

      expect(yield* start()).toBe(runId)
    }),
  ))

test('leaves a run that was active when the user quit until the user sends more', () =>
  timed(
    Effect.gen(function* () {
      const { append, start } = yield* fixture

      yield* append(accepted('first'))

      expect(yield* start('Quit')).toBe(runId)
      expect(yield* start()).toBe('Left open')

      yield* append(accepted('second'))

      expect(yield* start()).toBe(runId)
    }),
  ))

test('leaves a run whose last event is more than an hour old', () =>
  timed(
    Effect.gen(function* () {
      const { append, start } = yield* fixture

      yield* append(accepted('first'))

      yield* TestClock.adjust('61 minutes')

      expect(yield* start()).toBe('Left open')
    }),
  ))

test.each<[string, ThreadEventData]>([
  ['paused', { _tag: 'RunPaused', runId, reason: 'TransportFailed', message: 'Offline.' }],
  ['cancelled', { _tag: 'RunCancelled', runId }],
  [
    'waiting for an answer',
    {
      _tag: 'QuestionAsked',
      runId,
      toolCallId,
      questions: [{ question: 'Which one?', field: 'ShortText', options: [] }],
    },
  ],
])('leaves a run that is %s', (_, event) =>
  timed(
    Effect.gen(function* () {
      const { append, start } = yield* fixture

      yield* append([...accepted('first'), event])

      expect(yield* start()).toBe('Left open')
    }),
  ),
)

test('leaves a run that another process opens after the server started', () =>
  timed(
    Effect.gen(function* () {
      const { append, observe } = yield* fixture

      const late = yield* observe(false, append(accepted('first')))

      expect(late).toMatchObject({ continued: 0, attempts: [] })
      expect(yield* observe()).toMatchObject({ continued: 1 })
    }),
  ))

test('an answer gives a run new attempts', () =>
  timed(
    Effect.gen(function* () {
      const { append, observe } = yield* fixture

      yield* append(accepted('first'))

      yield* Effect.forEach([1, 2, 3, 4, 5], () => observe())

      expect(yield* observe()).toMatchObject({ continued: 0, attempts: [5] })

      yield* append([
        {
          _tag: 'QuestionAsked',
          runId,
          toolCallId,
          questions: [{ question: 'Which one?', field: 'ShortText', options: [] }],
        },
        {
          _tag: 'QuestionAnswered',
          runId,
          toolCallId,
          inputId: InputId.make('answer'),
          text: 'This one',
        },
        {
          _tag: 'ToolCallFinished',
          runId,
          toolCallId,
          outcome: { _tag: 'Completed', content: 'This one' },
        },
      ])

      expect(yield* observe()).toMatchObject({ continued: 1, attempts: [1] })
    }),
  ))

const threadWait: ReadonlyArray<ThreadEventData> = [
  ...accepted('first'),
  {
    _tag: 'ItemCompleted',
    runId,
    responseId: ResponseId.make('response'),
    item: {
      _tag: 'ToolCall',
      toolCallId,
      name: 'wait_thread',
      arguments: { request: 'review' },
    },
  },
  { _tag: 'ToolCallStarted', runId, toolCallId },
]

const workerReply: ReadonlyArray<ThreadEventData> = [
  ...accepted('first'),
  { _tag: 'TaskDelegated', runId, toolCallId, worker: ThreadId.make('worker'), task: 'Check.' },
  { _tag: 'TaskFinished', runId, toolCallId },
]

const request: ThreadOrigin = {
  thread: ThreadId.make('sender'),
  request: InputId.make('first'),
  kind: 'Request',
}

test.each<[string, ReadonlyArray<ThreadEventData>]>([
  ['a parked thread wait', threadWait],
  ['a saved worker reply', workerReply],
  ['a run that a thread request started', accepted('first', request)],
])('leaves %s to its own scheduler', (_, events) =>
  timed(
    Effect.gen(function* () {
      const { append, observe } = yield* fixture

      yield* append(events)

      expect(yield* observe()).toEqual({ continued: 0, attempts: [], mayWake: true })
    }),
  ),
)

test('a quit also holds a coordinator that was reading a worker reply', () =>
  timed(
    Effect.gen(function* () {
      const { append, observe } = yield* fixture

      yield* append(workerReply)

      yield* observe(true)

      expect(yield* observe()).toMatchObject({ continued: 0, mayWake: false })

      yield* append(accepted('second'))

      expect(yield* observe()).toMatchObject({ mayWake: true })
    }),
  ))
