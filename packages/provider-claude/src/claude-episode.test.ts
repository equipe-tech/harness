import { beforeAll, expect, test } from 'bun:test'

import type { ProviderError } from '@harness/agent-loop/model-provider'
import { Effect, Fiber, Queue, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import { streamEpisode } from './claude-episode.ts'
import type { ClaudeProcess } from './claude-process.ts'
import type { CliMessage } from './cli-protocol.ts'
import { makeExchange } from './tool-exchange.ts'

let failure: ProviderError

beforeAll(async () => {
  failure = await Effect.runPromise(
    Effect.gen(function* () {
      const lines = yield* Queue.unbounded<CliMessage>()
      const pulls = yield* Queue.unbounded<void>()

      const child: ClaudeProcess = {
        read: Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(lines))),
        write: () => Effect.void,
        isRunning: Effect.succeed(true),
        close: Effect.void,
        retire: Effect.void,
      }

      const response = yield* streamEpisode(
        child,
        makeExchange(child, new Map()),
        undefined,
        Effect.void,
        () => Effect.void,
      ).pipe(Stream.runDrain, Effect.flip, Effect.forkChild)

      yield* Queue.take(pulls)

      for (const at of ['90 seconds', '90 seconds', '90 seconds'] as const) {
        yield* TestClock.adjust(at)

        yield* Queue.offer(lines, { type: 'other' })

        yield* Queue.take(pulls)
      }

      yield* TestClock.adjust('2 minutes')

      return yield* Fiber.join(response)
    }).pipe(Effect.provide(TestClock.layer())),
  )
})

test('keeps reading past two minutes of activity and fails after two minutes of silence', () => {
  expect(failure.reason).toBe('InactivityTimeout')
})
