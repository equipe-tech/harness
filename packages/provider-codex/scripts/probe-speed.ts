import type { ModelProvider, ModelRequest } from '@harness/agent-loop/model-provider'
import { ResponseId } from '@harness/contracts/ids'
import { Effect } from 'effect'
import { FetchHttpClient } from 'effect/http'

import {
  billingName,
  collect,
  inputTokens,
  isRecord,
  millis,
  observeResponses,
  outputText,
  report,
} from './probe-responses.ts'

const speedCases = {
  solStandard: ['gpt-6.2-sol', 'standard'],
  solFast: ['gpt-6.2-sol', 'fast'],
  solUltrafast: ['gpt-6.2-sol', 'ultrafast'],
  astraStandard: ['gpt-6.2-astra', 'standard'],
  astraUltrafast: ['gpt-6.2-astra', 'ultrafast'],
} as const

const { solStandard, solFast, solUltrafast, astraStandard, astraUltrafast } = speedCases

const speedSchedule = [
  solStandard,
  solFast,
  solUltrafast,
  astraStandard,
  astraUltrafast,
  solFast,
  solStandard,
  astraUltrafast,
  astraStandard,
  solUltrafast,
  astraStandard,
  astraUltrafast,
]

const maxSpeedCalls = 12

interface SpeedSample {
  readonly firstTextMs: number
  readonly generationMs: number
  readonly outputTokensPerSecond: number
}

const speedStats = (values: ReadonlyArray<number>) => {
  const sorted = values.toSorted((a, b) => a - b)
  const lower = sorted[Math.floor((sorted.length - 1) / 2)]
  const upper = sorted[Math.floor(sorted.length / 2)]

  return lower === undefined || upper === undefined
    ? null
    : {
        median: millis((lower + upper) / 2),
        min: millis(sorted[0] ?? lower),
        max: millis(sorted.at(-1) ?? upper),
      }
}

const readRateLimitHeaders = (headers: Headers) =>
  new Map(
    Array.from(headers).filter(
      ([name]) =>
        billingName.test(name) ||
        /^x-codex-(primary|secondary)-/.test(name) ||
        name === 'retry-after',
    ),
  )

type RateLimitHeaders = ReturnType<typeof readRateLimitHeaders>

const changedRateLimitHeaders = (
  previous: RateLimitHeaders | undefined,
  current: RateLimitHeaders,
) =>
  previous
    ? [...new Set([...previous.keys(), ...current.keys()])]
        .filter((name) => previous.get(name) !== current.get(name))
        .sort()
    : null

const terminalTypes = new Set([
  'response.completed',
  'response.done',
  'response.incomplete',
  'response.failed',
])

const measureSpeed = Effect.fnUntraced(function* (
  provider: typeof ModelProvider.Service,
  request: ModelRequest,
  send: typeof fetch,
) {
  const httpStatuses: Array<number> = []
  let headers: RateLimitHeaders | undefined
  let reportedTier: string | null = null
  let reasoningTokens: number | null = null

  const observe = observeResponses(
    (response) => {
      httpStatuses.push(response.status)

      headers = readRateLimitHeaders(response.headers)
    },
    (type, { response }) => {
      if (!terminalTypes.has(type) || !isRecord(response)) {
        return
      }

      reportedTier = typeof response.service_tier === 'string' ? response.service_tier : null

      const usage = response.usage
      const details = isRecord(usage) ? usage.output_tokens_details : undefined

      reasoningTokens =
        isRecord(details) && typeof details.reasoning_tokens === 'number'
          ? details.reasoning_tokens
          : null
    },
    send,
  )

  const result = yield* collect(provider, request).pipe(
    Effect.provideService(FetchHttpClient.Fetch, observe),
    Effect.result,
  )

  return { result, headers, httpStatuses, reportedTier, reasoningTokens }
})

type SpeedMeasurement = Effect.Success<ReturnType<typeof measureSpeed>>

const speedSample = (
  response: Effect.Success<ReturnType<typeof collect>>,
  outputMatches: boolean,
): SpeedSample | null => {
  const { end, firstDelta, generationMs } = response

  if (
    !outputMatches ||
    end.stopReason !== 'Stop' ||
    end.unfinished ||
    end.usage.output === 0 ||
    firstDelta === undefined ||
    generationMs === undefined ||
    generationMs <= 0
  ) {
    return null
  }

  return {
    firstTextMs: firstDelta,
    generationMs,
    outputTokensPerSecond: (end.usage.output * 1000) / generationMs,
  }
}

const rounded = (value: number | undefined) => (value === undefined ? null : millis(value))

const speedUsage = (response: Effect.Success<ReturnType<typeof collect>> | null) => ({
  outputTokens: response?.end.usage.output ?? null,
  inputTokens: response === null ? null : inputTokens(response.end),
  cachedInputTokens: response?.end.usage.cacheRead ?? null,
  firstTextMs: rounded(response?.firstDelta),
  generationMs: rounded(response?.generationMs),
})

const speedReading = (measurement: SpeedMeasurement, answer: string) => {
  const { result, httpStatuses, reasoningTokens } = measurement
  const response = result._tag === 'Success' ? result.success : null
  const outputMatches = response === null ? null : outputText(response.items) === answer

  const sample =
    response && httpStatuses.length === 1 && (reasoningTokens ?? 0) === 0
      ? speedSample(response, outputMatches === true)
      : null

  return {
    sample,
    outputMatches,
    failure: result._tag === 'Failure' ? String(result.failure) : null,
    ...speedUsage(response),
    outputTokensPerSecond: rounded(sample?.outputTokensPerSecond),
  }
}

export const runSpeeds = Effect.fnUntraced(function* (
  provider: typeof ModelProvider.Service,
  baseRequest: ModelRequest,
) {
  const answer = Array.from(
    { length: 40 },
    (_, i) => `Shelf ${i + 1}: item ${17 * i + 11}, count ${29 * i + 5}.`,
  ).join('\n')

  const request: ModelRequest = {
    ...baseRequest,
    systemPrompt: 'Copy the text verbatim. Do not use Markdown or add an introduction.',
    messages: [
      { _tag: 'UserMessage', text: `Copy all 40 lines exactly, with no extra text:\n${answer}` },
    ],
  }

  const samples = new Map<(typeof speedSchedule)[number], Array<SpeedSample>>(
    Object.values(speedCases).map((testCase) => [testCase, []]),
  )

  let previousHeaders: RateLimitHeaders | undefined
  let calls = 0
  let failures = 0

  const send = Object.assign(
    (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      if (calls >= maxSpeedCalls) {
        return Promise.reject(new Error('Speed probe HTTP call budget exhausted.'))
      }

      calls += 1

      return fetch(input, init)
    },
    { preconnect: fetch.preconnect },
  )

  report('speed-method', {
    maxSpeedCalls,
    note: 'Reported tier is informational. ChatGPT may report default for accelerated responses, so use generation throughput to compare speeds.',
  })

  for (const testCase of speedSchedule) {
    const [model, speed] = testCase

    const measurement = yield* measureSpeed(
      provider,
      { ...request, responseId: ResponseId.make(crypto.randomUUID()), model, speed },
      send,
    )

    const { headers, httpStatuses, reportedTier, reasoningTokens } = measurement
    const { sample, ...reading } = speedReading(measurement, answer)

    if (sample) {
      samples.get(testCase)?.push(sample)
    } else {
      failures += 1
    }

    report('speed', {
      model,
      speed,
      httpStatuses,
      reportedTier,
      reasoningTokens,
      ...reading,
      validSample: sample !== null,
      rateLimitOrCreditsHeaders: [...(headers?.keys() ?? [])].sort(),
      changedRateLimitOrCreditsHeaders: headers
        ? changedRateLimitHeaders(previousHeaders, headers)
        : null,
    })

    previousHeaders = headers ?? previousHeaders
  }

  for (const [[model, speed], observed] of samples) {
    report('speed-summary', {
      model,
      speed,
      samples: observed.length,
      firstTextMs: speedStats(observed.map((sample) => sample.firstTextMs)),
      generationMs: speedStats(observed.map((sample) => sample.generationMs)),
      outputTokensPerSecond: speedStats(observed.map((sample) => sample.outputTokensPerSecond)),
    })
  }

  report('speed-run', { calls, failures })

  if (failures > 0) {
    return yield* Effect.fail(`${failures} speed probe request(s) did not produce a valid sample.`)
  }
})
