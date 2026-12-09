import type { ModelProvider, ModelRequest } from '@harness/agent-loop/model-provider'
import { ResponseId } from '@harness/contracts/ids'
import { Effect } from 'effect'

import { millis, report } from './probe-responses.ts'
import { measureSpeed } from './probe-speed-sample.ts'
import type { RateLimitHeaders, SpeedSample } from './probe-speed-sample.ts'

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

const changedRateLimitHeaders = (
  previous: RateLimitHeaders | undefined,
  current: RateLimitHeaders,
) =>
  previous
    ? [...new Set([...previous.keys(), ...current.keys()])]
        .filter((name) => previous.get(name) !== current.get(name))
        .sort()
    : null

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
      {
        _tag: 'UserMessage',
        attachments: [],
        mentions: [],
        text: `Copy all 40 lines exactly, with no extra text:\n${answer}`,
      },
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

    const { headers, httpStatuses, sample, reading } = yield* measureSpeed(
      provider,
      { ...request, responseId: ResponseId.make(crypto.randomUUID()), model, speed },
      answer,
      { send },
    )

    if (sample) {
      samples.get(testCase)?.push(sample)
    } else {
      failures += 1
    }

    report('speed', {
      model,
      speed,
      httpStatuses,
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
