import { expect, test } from 'bun:test'

import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, ResponseId, RunId } from '@harness/contracts/ids'
import { Context, Effect, Layer } from 'effect'
import { TestClock } from 'effect/testing'

import { scriptedProvider, stop } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { pollUntil, run, serve, threadProject } from './scenario.test-utils.ts'

test('resumes a run at the time of a retry scheduled before a restart, with its count', () =>
  run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject
      const store = Context.get(yield* Layer.build(ThreadStore.sqlite(database)), ThreadStore)
      const runId = RunId.make('retrying')
      const responseId = ResponseId.make('failed')
      const inputId = InputId.make('work')

      yield* store.appendBatch(id, [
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
      ])

      const provider = scriptedProvider([stop])

      yield* serve(database, provider)

      yield* TestClock.setTime(1999)

      expect(provider.requests).toHaveLength(0)

      yield* TestClock.setTime(2000)

      const history = yield* TestClock.withLive(
        pollUntil(store.read(id), (saved) => saved.at(-1)?._tag === 'RunEnded'),
      )

      expect(provider.requests).toHaveLength(1)
      expect(provider.requestAt(0).runId).toBe(runId)

      expect(
        history.flatMap((event) => (event._tag === 'ResponseStarted' ? [event.attempt] : [])),
      ).toEqual([1, 2])
    }).pipe(Effect.provide(TestClock.layer())),
  ))
