import { expect, test } from 'bun:test'

import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, RunId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Deferred, Effect } from 'effect'
import { TestClock } from 'effect/testing'

import { hold, scriptedProvider } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { makeInterruptedRuns } from './interrupted-runs.ts'
import { run, serve, threadProject } from './scenario.test-utils.ts'

const runId = RunId.make('open')

const accepted = (name: string): ReadonlyArray<ThreadEventData> => {
  const inputId = InputId.make(name)

  return [
    {
      _tag: 'InputQueued',
      inputId,
      text: 'Work',
      delivery: 'Interrupt',
      attachments: [],
      mentions: [],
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
        const provider = scriptedProvider([() => hold(requested)])
        const execution = yield* serve(database, provider, directory)
        const runs = yield* makeInterruptedRuns(database, execution.authority)

        yield* runs.resume(execution)

        if (!execution.agentBusy(id)) {
          return 'Left open'
        }

        yield* Deferred.await(requested)

        if (end === 'Quit') {
          yield* runs.hold
        }

        return provider.requestAt(0).runId
      }),
    )

  return { append, start }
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
      toolCallId: ToolCallId.make('ask'),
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
