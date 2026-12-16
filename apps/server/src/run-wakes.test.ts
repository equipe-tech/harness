import { expect, test } from 'bun:test'

import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, ResponseId, RunId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Context, Deferred, Effect, Layer } from 'effect'
import { TestClock } from 'effect/testing'

import {
  hold,
  scriptedProvider,
  stop,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { pollUntil, run, serve, threadProject } from './scenario.test-utils.ts'

const runId = RunId.make('retrying')
const responseId = ResponseId.make('failed')
const inputId = InputId.make('work')

const savedRetry: ReadonlyArray<ThreadEventData> = [
  {
    _tag: 'InputQueued',
    inputId,
    text: 'Work',
    delivery: 'Interrupt',
    attachments: [],
    mentions: [],
  },
  { _tag: 'InputAccepted', inputId, runId },
  {
    _tag: 'ResponseStarted',
    runId,
    responseId,
    model: 'stub',
    thinking: 'low',
    speed: 'standard',
    attempt: 1,
  },
  { _tag: 'ResponseFailed', runId, responseId, reason: 'ProviderFailed' },
  {
    _tag: 'ResponseRetryScheduled',
    runId,
    responseId,
    reason: 'ProviderFailed',
    attempt: 1,
    retryAt: 2000,
  },
]

const restart = Effect.fnUntraced(function* (provider: ReturnType<typeof scriptedProvider>) {
  const { database, id } = yield* threadProject
  const store = Context.get(yield* Layer.build(ThreadStore.sqlite(database)), ThreadStore)

  yield* store.appendBatch(id, savedRetry)

  const execution = yield* serve(database, provider)

  const ended = TestClock.withLive(
    pollUntil(store.read(id), (saved) => saved.at(-1)?._tag === 'RunEnded'),
  )

  return { id, execution, ended }
})

test('resumes a run at the time of a retry scheduled before a restart, with its count', () =>
  run(
    Effect.gen(function* () {
      const provider = scriptedProvider([stop])
      const { ended } = yield* restart(provider)

      yield* TestClock.setTime(1999)

      expect(provider.requests).toHaveLength(0)

      yield* TestClock.setTime(2000)

      const history = yield* ended

      expect(provider.requests).toHaveLength(1)
      expect(provider.requestAt(0).runId).toBe(runId)

      expect(
        history.flatMap((event) => (event._tag === 'ResponseStarted' ? [event.attempt] : [])),
      ).toEqual([1, 2])
    }).pipe(Effect.provide(TestClock.layer())),
  ))

test('accepts steering once the request of a resumed retry starts', () =>
  run(
    Effect.gen(function* () {
      const opened = Deferred.makeUnsafe<void>()
      const provider = scriptedProvider([() => hold(opened), stop])
      const { id, execution, ended } = yield* restart(provider)
      const steered = InputId.make('steer')

      yield* TestClock.setTime(2000)

      yield* Deferred.await(opened)

      expect(yield* execution.steer({ id, runId, inputId: steered, text: 'Use the cache.' })).toBe(
        steered,
      )

      yield* ended

      expect(provider.requestAt(1)).toMatchObject({ runId })

      expect(provider.requestAt(1).messages.at(-1)).toMatchObject({
        _tag: 'UserMessage',
        text: 'Use the cache.',
      })
    }).pipe(Effect.provide(TestClock.layer())),
  ))
