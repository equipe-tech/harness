import { expect, test } from 'bun:test'

import { ModelProvider } from '@harness/agent-loop/model-provider'
import { Effect, Layer } from 'effect'
import { FetchHttpClient } from 'effect/http'

import {
  execute,
  frame,
  message,
  request,
  sse,
  storedSignInLayer,
  text,
} from '../src/provider-codex.fixture.ts'
import { codexLayer } from '../src/provider-codex.ts'
import { measureSpeed } from './probe-speed-sample.ts'

const answer = 'Shelf 1 has 14 parts.'
const encoder = new TextEncoder()

const provider = codexLayer.pipe(
  Layer.provide(storedSignInLayer),
  Layer.provide(FetchHttpClient.layer),
)

const sendChunks = (chunks: ReadonlyArray<string>) =>
  Object.assign(
    () =>
      Promise.resolve(
        sse(
          new ReadableStream<Uint8Array>({
            start(controller) {
              for (const chunk of chunks) {
                controller.enqueue(encoder.encode(chunk))
              }

              controller.close()
            },
          }),
        ),
      ),
    { preconnect: fetch.preconnect },
  )

const end = (reasoningTokens: number | null) => {
  const usage = { input_tokens: 40, output_tokens: 12 }

  return frame('response.completed', {
    response: {
      status: 'completed',
      service_tier: 'default',
      usage:
        reasoningTokens === null
          ? usage
          : { ...usage, output_tokens_details: { reasoning_tokens: reasoningTokens } },
    },
  })
}

const measure = (chunks: ReadonlyArray<string>) => {
  let elapsed = 75

  const now = () => {
    elapsed += 25

    return elapsed
  }

  return Effect.gen(function* () {
    return yield* measureSpeed(yield* ModelProvider, request, answer, {
      send: sendChunks(chunks),
      now,
    })
  }).pipe(Effect.provide(provider))
}

test('times streamed text from the Responses request and requires confirmed zero reasoning tokens', async () => {
  const first = text(answer)
  const exact = message(answer)

  const [measured, withReasoning, withoutReasoningUsage] = await execute(
    Effect.all([
      measure([first, exact + end(0)]),
      measure([first, exact + end(3)]),
      measure([first, exact + end(null)]),
    ]),
  )

  expect(measured).toMatchObject({
    httpStatuses: [200],
    sample: { firstTextMs: 25, generationMs: 25, outputTokensPerSecond: 480 },
    reading: { reportedTier: 'default', reasoningTokens: 0, outputMatches: true },
  })

  expect(withReasoning).toMatchObject({
    sample: null,
    reading: { reasoningTokens: 3, outputMatches: true, outputTokensPerSecond: null },
  })

  expect(withoutReasoningUsage).toMatchObject({
    sample: null,
    reading: { reasoningTokens: null, outputMatches: true, outputTokensPerSecond: null },
  })
})
