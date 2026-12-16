import { expect, test } from 'bun:test'

import { ModelProvider } from '@harness/agent-loop/model-provider'
import { Effect, Layer } from 'effect'
import { FetchHttpClient } from 'effect/http'

import {
  execute,
  frame,
  item,
  message,
  request,
  sse,
  storedSignInLayer,
  text,
} from '../src/provider-codex.fixture.ts'
import { codexLayer } from '../src/provider-codex.ts'
import { observeResponses } from './probe-responses.ts'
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

test('excludes a text delta and terminal event delivered in the same chunk', async () => {
  const buffered = await execute(measure([text(answer) + message(answer) + end(0)]))

  expect(buffered).toMatchObject({
    sample: null,
    reading: { firstTextMs: 25, generationMs: 0, outputMatches: true, outputTokensPerSecond: null },
  })
})

test('excludes a response with extra whitespace', async () => {
  const output = `${answer}\n`

  const measured = await execute(measure([text(output), message(output) + end(0)]))

  expect(measured).toMatchObject({ sample: null, reading: { outputMatches: false } })
})

test('excludes a refusal even when its text matches the speed sample exactly', async () => {
  const refused = item({ type: 'message', content: [{ type: 'refusal', refusal: answer }] })

  const measured = await execute(measure([text(answer), refused + end(0)]))

  expect(measured).toMatchObject({ sample: null, reading: { outputMatches: true } })
})

test('reports a failed non-streaming response to the billing observer', async () => {
  const statuses: Array<number> = []

  const send = Object.assign(() => Promise.resolve(new Response(null, { status: 401 })), {
    preconnect: fetch.preconnect,
  })

  const observe = observeResponses(
    ({ status }) => statuses.push(status),
    () => {
      throw new Error('Unexpected stream event.')
    },
    send,
  )

  await observe('https://unit.invalid/oauth/token')

  expect(statuses).toEqual([401])
})
