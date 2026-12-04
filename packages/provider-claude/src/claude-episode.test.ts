import { beforeAll, expect, test } from 'bun:test'

import type { ProviderError } from '@harness/agent-loop/model-provider'
import { Effect, Fiber, Queue, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import { streamEpisode } from './claude-episode.ts'
import type { ClaudeProcess } from './claude-process.ts'
import { decodeLine } from './cli-protocol.ts'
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

const failedEpisode = (fields: Record<string, string | number | null>) => {
  const child: ClaudeProcess = {
    read: decodeLine(
      JSON.stringify({ type: 'result', subtype: 'success', is_error: true, ...fields }),
    ),
    write: () => Effect.void,
    isRunning: Effect.succeed(true),
    close: Effect.void,
    retire: Effect.void,
  }

  return Effect.runPromise(
    streamEpisode(
      child,
      makeExchange(child, new Map()),
      undefined,
      Effect.void,
      () => Effect.void,
    ).pipe(Stream.runDrain, Effect.flip),
  )
}

const failedResults = [
  [
    'subscription usage limit',
    {
      terminal_reason: 'api_error',
      api_error_status: 429,
      api_error_type: 'rate_limit_error',
      api_error: 'usage_limit_reached',
    },
    'UsageLimitReached',
  ],
  [
    'subscription server throttle',
    { terminal_reason: 'api_error', api_error_status: 429, api_error_type: 'rate_limit_error' },
    'RateLimited',
  ],
  ['HTTP 429 without a reason field', { api_error_status: 429 }, 'RateLimited'],
  ['HTTP 408 request timeout', { api_error_status: 408 }, 'TransportFailed'],
  ['HTTP 409 lock timeout', { api_error_status: 409 }, 'ProviderFailed'],
  [
    'overloaded',
    { terminal_reason: 'api_error', api_error_status: 529, api_error_type: 'overloaded_error' },
    'ProviderFailed',
  ],
  [
    'internal server error',
    { terminal_reason: 'api_error', api_error_status: 500, api_error_type: 'api_error' },
    'ProviderFailed',
  ],
  [
    'connection reset by the API',
    { terminal_reason: 'api_error', api_error_status: 500 },
    'ProviderFailed',
  ],
  [
    'authentication failure',
    { terminal_reason: 'api_error', api_error_status: 401, api_error_type: 'authentication_error' },
    'ProviderUnavailable',
  ],
  [
    'permission failure',
    { terminal_reason: 'api_error', api_error_status: 403, api_error_type: 'permission_error' },
    'ProviderUnavailable',
  ],
  [
    'unknown model',
    { terminal_reason: 'api_error', api_error_status: 404, api_error_type: 'not_found_error' },
    'ProviderUnavailable',
  ],
  [
    'invalid request',
    {
      terminal_reason: 'api_error',
      api_error_status: 400,
      api_error_type: 'invalid_request_error',
    },
    'InvalidRequest',
  ],
  [
    'HTTP 400 with only overflow text',
    { api_error_status: 400, result: 'Prompt is too long' },
    'ContextOverflow',
  ],
  [
    'prompt too long',
    {
      terminal_reason: 'prompt_too_long',
      api_error_status: 400,
      api_error_type: 'invalid_request_error',
    },
    'ContextOverflow',
  ],
  [
    'request too large',
    { terminal_reason: 'image_error', api_error_status: 413, api_error_type: 'request_too_large' },
    'InvalidRequest',
  ],
  ['malformed stream', { terminal_reason: 'api_error', api_error_status: null }, 'StreamFailed'],
  [
    'dead proxy',
    { terminal_reason: 'api_error', api_error_status: null, api_error: 'connection_failed' },
    'TransportFailed',
  ],
  ['older CLI without reason fields', {}, 'StreamFailed'],
] satisfies Array<[string, Record<string, string | number | null>, ProviderError['reason']]>

test.each(failedResults)('classifies a failed CLI result for %s', async (_name, fields, reason) => {
  expect((await failedEpisode(fields)).reason).toBe(reason)
})

test('shows the usage limit reset time without subsequent CLI result lines', async () => {
  const reset = "You've hit your 5-hour limit · resets 7:14pm (America/Sao_Paulo)"

  const error = await failedEpisode({
    api_error: 'usage_limit_reached',
    result: `${reset}\nMore details on another line.`,
  })

  expect(error.message).toEndWith(reset)
})

test.each(['\u0085', '\u2028', '\u2029'])(
  'omits CLI detail after a Unicode line break (%j)',
  async (lineBreak) => {
    const error = await failedEpisode({ result: `First line${lineBreak}Another line` })

    expect(error.message).toEndWith('First line')
  },
)

test('makes bidirectional controls visible in CLI failure details', async () => {
  const error = await failedEpisode({ result: 'Try again after \u202e7:14pm\u202c.' })

  expect(error.message).toEndWith(String.raw`Try again after \u202e7:14pm\u202c.`)
})

test('clips the CLI failure detail to 300 characters', async () => {
  const detail = 'a'.repeat(300)

  const error = await failedEpisode({ result: `${detail}extra text` })

  expect(error.message).toEndWith(detail)
})
