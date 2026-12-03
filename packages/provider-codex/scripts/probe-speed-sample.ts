import type { ModelProvider, ModelRequest } from '@harness/agent-loop/model-provider'
import { Effect } from 'effect'
import type { Result } from 'effect'
import { FetchHttpClient } from 'effect/http'

import {
  billingName,
  collect,
  inputTokens,
  isRecord,
  millis,
  observeResponses,
  outputText,
} from './probe-responses.ts'

export interface SpeedSample {
  readonly firstTextMs: number
  readonly generationMs: number
  readonly outputTokensPerSecond: number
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

export type RateLimitHeaders = ReturnType<typeof readRateLimitHeaders>

const terminalTypes = new Set([
  'response.completed',
  'response.done',
  'response.incomplete',
  'response.failed',
])

const noDiagnostics = { reportedTier: null, reasoningTokens: null }

const readDiagnostics = (response: unknown) => {
  if (!isRecord(response)) {
    return noDiagnostics
  }

  const { service_tier, usage } = response
  const details = isRecord(usage) ? usage.output_tokens_details : undefined
  const reasoningTokens = isRecord(details) ? details.reasoning_tokens : undefined

  return {
    reportedTier: typeof service_tier === 'string' ? service_tier : null,
    reasoningTokens: typeof reasoningTokens === 'number' ? reasoningTokens : null,
  }
}

const speedSample = (
  end: Effect.Success<ReturnType<typeof collect>>['end'],
  { firstTextMs, generationMs }: { firstTextMs: number | null; generationMs: number | null },
): SpeedSample | null => {
  if (
    end.stopReason !== 'Stop' ||
    end.unfinished ||
    end.usage.output === 0 ||
    firstTextMs === null ||
    generationMs === null ||
    generationMs <= 0
  ) {
    return null
  }

  return {
    firstTextMs,
    generationMs,
    outputTokensPerSecond: (end.usage.output * 1000) / generationMs,
  }
}

const rounded = (value: number | null) => (value === null ? null : millis(value))

const readUsage = (response: Effect.Success<ReturnType<typeof collect>> | null) => ({
  outputTokens: response?.end.usage.output ?? null,
  inputTokens: response === null ? null : inputTokens(response.end),
  cachedInputTokens: response?.end.usage.cacheRead ?? null,
})

interface FirstText {
  readonly at: number
  readonly elapsed: number
}

interface Terminal {
  readonly at: number
  readonly diagnostics: ReturnType<typeof readDiagnostics>
}

const readTiming = (firstText: FirstText | undefined, terminal: Terminal | undefined) => ({
  firstTextMs: firstText?.elapsed ?? null,
  generationMs: firstText && terminal ? terminal.at - firstText.at : null,
})

const readOutput = (
  result: Result.Result<
    Effect.Success<ReturnType<typeof collect>>,
    Effect.Error<ReturnType<typeof collect>>
  >,
  answer: string,
) => {
  if (result._tag === 'Failure') {
    return { end: null, outputMatches: null, failure: String(result.failure), ...readUsage(null) }
  }

  const { end, items } = result.success

  return {
    end,
    outputMatches: outputText(items) === answer,
    failure: null,
    ...readUsage(result.success),
  }
}

export const measureSpeed = Effect.fnUntraced(function* (
  provider: typeof ModelProvider.Service,
  request: ModelRequest,
  answer: string,
  { send, now }: { send: typeof fetch; now?: () => number },
) {
  const httpStatuses: Array<number> = []
  let headers: RateLimitHeaders | undefined
  let firstText: FirstText | undefined
  let terminal: Terminal | undefined

  const observe = observeResponses(
    (response, sse) => {
      if (!sse) {
        return
      }

      httpStatuses.push(response.status)

      headers = readRateLimitHeaders(response.headers)
    },
    (type, { response, delta }, { sentAt, arrivedAt }) => {
      if (terminal) {
        return
      }

      if (type === 'response.output_text.delta' && typeof delta === 'string' && delta !== '') {
        firstText ??= { at: arrivedAt, elapsed: arrivedAt - sentAt }
      }

      if (terminalTypes.has(type)) {
        terminal = { at: arrivedAt, diagnostics: readDiagnostics(response) }
      }
    },
    send,
    now,
  )

  const result = yield* collect(provider, request).pipe(
    Effect.provideService(FetchHttpClient.Fetch, observe),
    Effect.result,
  )

  const { end, ...output } = readOutput(result, answer)
  const timing = readTiming(firstText, terminal)
  const diagnostics = terminal?.diagnostics ?? noDiagnostics

  const sample =
    end && output.outputMatches && httpStatuses.length === 1 && diagnostics.reasoningTokens === 0
      ? speedSample(end, timing)
      : null

  return {
    headers,
    sample,
    httpStatuses,
    reading: {
      ...diagnostics,
      ...output,
      firstTextMs: rounded(timing.firstTextMs),
      generationMs: rounded(timing.generationMs),
      outputTokensPerSecond: rounded(sample?.outputTokensPerSecond ?? null),
    },
  }
})
