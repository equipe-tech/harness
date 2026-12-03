import { ModelProvider } from '@harness/agent-loop/model-provider'
import type { ModelRequest } from '@harness/agent-loop/model-provider'
import type { ModelMessage, ResponseItem } from '@harness/agent-loop/thread-projections'
import { ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Effect, Option, Stream } from 'effect'
import type { Schema } from 'effect'
import { FetchHttpClient } from 'effect/http'

import { codexLayerBun } from '../src/provider-codex.ts'
import {
  collect,
  inputTokens,
  isRecord,
  millis,
  observeResponses,
  outputText,
  requireValue,
} from './probe-responses.ts'

const cheapModel = 'gpt-6-luna'

const lookup = {
  name: 'lookup',
  description: 'Return the probe value.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
}

const makeRequest = (
  threadId: ThreadId,
  messages: ReadonlyArray<ModelMessage>,
  tools: ModelRequest['tools'],
  model = cheapModel,
  systemPrompt = 'Follow the latest user request. When asked for a lookup value, return just the value.',
): ModelRequest => ({
  threadId,
  runId: RunId.make('probe'),
  responseId: ResponseId.make(crypto.randomUUID()),
  systemPrompt,
  model,
  thinking: 'low',
  speed: 'standard',
  messages,
  tools,
})

const user = (text: string): ModelMessage => ({ _tag: 'UserMessage', text })

const result = (toolCallId: ToolCallId, content: string): ModelMessage => ({
  _tag: 'ToolResult',
  toolCallId,
  outcome: { _tag: 'Completed', content },
})

const modelResponse = (
  responseId: ResponseId,
  items: ReadonlyArray<ResponseItem>,
): ModelMessage => ({
  _tag: 'ModelResponse',
  responseId,
  items,
})

const report = (section: string, data: Readonly<Record<string, Schema.Json>>) =>
  process.stdout.write(`${JSON.stringify({ section, ...data })}\n`)

const billingName = /credit|billing|rate.?limit|overage|charge/i

const collectSignals = (data: Schema.Json, path = ''): ReadonlyArray<string> =>
  isRecord(data)
    ? Object.entries(data).flatMap(([name, value]) => {
        const field = path ? `${path}.${name}` : name

        return billingName.test(name) ? [field] : collectSignals(value, field)
      })
    : []

const billingObserver = () => {
  let initialBalance: string | null = null
  let balanceSamples = 0
  let balanceChanged = false
  const statusCodes: Array<number> = []
  const headerNames = new Set<string>()
  const streamSignals = new Set<string>()

  const observe = observeResponses(
    ({ status, headers }) => {
      statusCodes.push(status)

      for (const name of headers.keys()) {
        if (name.startsWith('x-codex-') && name !== 'x-codex-turn-state') {
          headerNames.add(name)
        }
      }

      const balance = headers.get('x-codex-credits-balance')

      if (balance !== null) {
        balanceSamples += 1

        initialBalance ??= balance

        balanceChanged ||= balance !== initialBalance
      }
    },
    (type, data) => {
      if (billingName.test(type)) {
        streamSignals.add(type)
      }

      for (const field of collectSignals(data)) {
        streamSignals.add(`${type}:${field}`)
      }
    },
  )

  return {
    observe,
    snapshot: () => ({
      statusCodes,
      headerNames: [...headerNames].sort(),
      balanceSamples,
      balanceChanged: balanceSamples < 2 ? 'unknown' : balanceChanged,
      streamSignals: [...streamSignals].sort(),
    }),
  }
}

const inventory = () =>
  Array.from(
    { length: 210 },
    (_, i) => `Shelf ${i}: inventory item ${17 * i + 11}, quantity ${29 * i + 5}.`,
  ).join('\n')

const cacheAndTools = Effect.fnUntraced(function* (
  provider: typeof ModelProvider.Service,
  model: string,
  run: number,
) {
  const thread = ThreadId.make(crypto.randomUUID())

  const systemPrompt = `Synthetic inventory fixture ${crypto.randomUUID()}\n${inventory()}\nReturn only the lookup result.`
  const prefix = user('Call lookup now, then reply with its result.')
  const first = makeRequest(thread, [prefix], [lookup], model, systemPrompt)
  const initial = yield* collect(provider, first)

  const call = yield* requireValue(
    initial.items.find((item) => item._tag === 'ToolCall'),
    'The model did not call lookup.',
  )

  const second = makeRequest(
    thread,
    [prefix, modelResponse(first.responseId, initial.items), result(call.toolCallId, 'VIOLET')],
    [lookup],
    model,
    systemPrompt,
  )

  const continued = yield* collect(provider, second)

  if (
    call.name !== lookup.name ||
    initial.end.stopReason !== 'ToolUse' ||
    outputText(continued.items) !== 'VIOLET'
  ) {
    return yield* Effect.fail('The model did not finish the lookup round as requested.')
  }

  const tokens = [inputTokens(initial.end), inputTokens(continued.end)]

  if (tokens.some((count) => count < 1024)) {
    return yield* Effect.fail('The cache probe did not reach the 1,024-token minimum.')
  }

  report('tool-and-cache', {
    model,
    run,
    itemCloseToResponseEndMs: initial.toolToEndMs,
    inputTokens: tokens,
    cachedInputTokens: [initial.end.usage.cacheRead, continued.end.usage.cacheRead],
    cacheWriteTokens: [initial.end.usage.cacheWrite, continued.end.usage.cacheWrite],
  })
})

const interruptAndReplay = Effect.fnUntraced(function* (provider: typeof ModelProvider.Service) {
  const thread = ThreadId.make(crypto.randomUUID())
  const foreignId = ToolCallId.make('toolu_probe_lookup')

  const history = [
    user('Look up the probe value.'),
    modelResponse(ResponseId.make('foreign'), [
      {
        _tag: 'Reasoning',
        text: 'I should look up the probe value.',
        signature: { model: 'claude-haiku-5-5', value: 'probe-foreign-signature' },
      },
      { _tag: 'ToolCall', name: 'lookup', arguments: {}, toolCallId: foreignId },
    ]),
    result(foreignId, 'AMBER'),
    user('Write the numbers from one to two hundred, one per line.'),
  ]

  const fetch = yield* FetchHttpClient.Fetch
  let initialSignal: AbortSignal | null | undefined

  const observeInitial = (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ) => {
    if (new Headers(init?.headers).get('accept') === 'text/event-stream') {
      initialSignal = init?.signal
    }

    return fetch(input, init)
  }

  const start = performance.now()

  const firstDelta = yield* provider.stream(makeRequest(thread, history, [lookup])).pipe(
    Stream.filter((event) => event._tag === 'TextDelta' && event.text.length > 0),
    Stream.map(() => performance.now() - start),
    Stream.runHead,
    Effect.provideService(
      FetchHttpClient.Fetch,
      Object.assign(observeInitial, { preconnect: fetch.preconnect }),
    ),
  )

  const elapsed = yield* requireValue(
    Option.getOrUndefined(firstDelta),
    'The interrupted request did not emit text.',
  )

  const initialRequestAborted = initialSignal?.aborted === true

  if (!initialRequestAborted) {
    report('interrupt-and-replay', { model: cheapModel, initialRequestAborted })

    return yield* Effect.fail('Fetch did not abort before replay.')
  }

  const resumed = yield* collect(
    provider,
    makeRequest(
      thread,
      [...history, user('Ignore the list. Reply with the earlier lookup result only.')],
      [lookup],
    ),
  )

  const resumedDelta = yield* requireValue(
    resumed.firstDelta,
    'The next request did not emit text.',
  )

  const replayedToolResult = outputText(resumed.items)

  if (replayedToolResult !== 'AMBER') {
    return yield* Effect.fail('The model did not replay the Claude-shaped lookup result.')
  }

  report('interrupt-and-replay', {
    model: cheapModel,
    initialRequestAborted,
    initialFirstTokenMs: millis(elapsed),
    nextRequestFirstTokenMs: millis(resumedDelta),
    replayedToolResult,
  })
})

const speedCases = [
  ['gpt-6.2-sol', 'standard'],
  ['gpt-6.2-sol', 'fast'],
  ['gpt-6.2-sol', 'ultrafast'],
  ['gpt-6.2-astra', 'ultrafast'],
] as const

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
) {
  const start = performance.now()
  const httpStatuses: Array<number> = []
  let headers: RateLimitHeaders | undefined
  let reportedTier: string | null = null
  let firstTextMs: number | null = null

  const observe = observeResponses(
    (response) => {
      httpStatuses.push(response.status)

      headers = readRateLimitHeaders(response.headers)
    },
    (type, data) => {
      if (type === 'response.output_text.delta' && data.delta) {
        firstTextMs ??= millis(performance.now() - start)
      }

      if (
        terminalTypes.has(type) &&
        isRecord(data.response) &&
        typeof data.response.service_tier === 'string'
      ) {
        reportedTier = data.response.service_tier
      }
    },
  )

  const result = yield* collect(provider, request).pipe(
    Effect.provideService(FetchHttpClient.Fetch, observe),
    Effect.result,
  )

  return {
    result,
    headers,
    httpStatuses,
    reportedTier,
    firstTextMs,
    totalMs: performance.now() - start,
  }
})

const speedUsage = (
  measurement: Effect.Success<ReturnType<typeof measureSpeed>>,
  answer: string,
) => {
  const { result, firstTextMs, totalMs } = measurement

  if (result._tag === 'Failure') {
    return {
      firstTextMs,
      totalMs: millis(totalMs),
      failure: String(result.failure),
      outputMatches: null,
      outputTokens: null,
      outputTokensPerSecond: null,
      inputTokens: null,
      cachedInputTokens: null,
    }
  }

  const response = result.success
  const outputTokens = response.end.usage.output

  return {
    firstTextMs: response.firstDelta === undefined ? firstTextMs : millis(response.firstDelta),
    totalMs: millis(totalMs),
    failure: null,
    outputMatches: outputText(response.items) === answer,
    outputTokens,
    outputTokensPerSecond: millis((outputTokens * 1000) / totalMs),
    inputTokens: inputTokens(response.end),
    cachedInputTokens: response.end.usage.cacheRead,
  }
}

const verifiedSpeedOutput = (usage: ReturnType<typeof speedUsage>) =>
  usage.outputMatches && usage.firstTextMs !== null && (usage.inputTokens ?? 0) >= 1024

const runSpeeds = Effect.fnUntraced(function* (provider: typeof ModelProvider.Service) {
  const answer =
    'one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty'

  const systemPrompt = `Synthetic inventory fixture ${crypto.randomUUID()}\n${inventory()}\nIgnore the inventory and follow the user request.`

  const request = makeRequest(
    ThreadId.make(crypto.randomUUID()),
    [user(`Copy this line exactly, with no extra text:\n${answer}`)],
    [],
    'gpt-6.2-sol',
    systemPrompt,
  )

  let previousHeaders: RateLimitHeaders | undefined
  let unexpected = 0

  for (const [model, speed] of speedCases) {
    const measurement = yield* measureSpeed(provider, {
      ...request,
      responseId: ResponseId.make(crypto.randomUUID()),
      model,
      speed,
    })

    const { headers, httpStatuses, reportedTier } = measurement
    const usage = speedUsage(measurement, answer)

    report('speed', {
      model,
      speed,
      httpStatuses,
      reportedTier,
      ...usage,
      rateLimitOrCreditsHeaders: [...(headers?.keys() ?? [])].sort(),
      changedRateLimitOrCreditsHeaders: headers
        ? changedRateLimitHeaders(previousHeaders, headers)
        : null,
    })

    previousHeaders = headers ?? previousHeaders

    const rejected = model === 'gpt-6.2-astra' && httpStatuses.at(-1) === 400

    if (!rejected && !verifiedSpeedOutput(usage)) {
      unexpected += 1
    }
  }

  if (unexpected > 0) {
    return yield* Effect.fail(`${unexpected} speed probe request(s) did not complete as expected.`)
  }
})

const speedMode = process.argv[2] === 'speed'
const billing = billingObserver()

const program = Effect.gen(function* () {
  const provider = yield* ModelProvider

  if (speedMode) {
    return yield* runSpeeds(provider)
  }

  for (const run of [1, 2]) {
    yield* cacheAndTools(provider, 'gpt-6.2-sol', run)

    yield* cacheAndTools(provider, cheapModel, run)
  }

  yield* interruptAndReplay(provider)
}).pipe(
  Effect.provide(codexLayerBun),
  Effect.provideService(FetchHttpClient.Fetch, billing.observe),
  Effect.timeout('60 seconds'),
  Effect.result,
)

const outcome = await Effect.runPromise(program)

if (!speedMode) {
  report('billing', billing.snapshot())
}

if (outcome._tag === 'Failure') {
  process.stderr.write(`${outcome.failure}\n`)

  process.exitCode = 1
}
