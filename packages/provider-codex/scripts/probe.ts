import { ModelProvider } from '@harness/agent-loop/model-provider'
import type { ModelRequest } from '@harness/agent-loop/model-provider'
import type { ModelMessage, ResponseItem } from '@harness/agent-loop/thread-projections'
import { ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Effect, Option, Stream } from 'effect'
import type { Schema } from 'effect'
import { FetchHttpClient } from 'effect/http'

import { codexLayerBun } from '../src/provider-codex.ts'
import {
  billingName,
  collect,
  inputTokens,
  isRecord,
  millis,
  observeResponses,
  outputText,
  report,
  requireValue,
} from './probe-responses.ts'
import { runSpeeds } from './probe-speed.ts'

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
  account: Option.none(),
  systemPrompt,
  model,
  thinking: 'low',
  speed: 'standard',
  messages,
  tools,
})

const user = (text: string): ModelMessage => ({
  _tag: 'UserMessage',
  attachments: [],
  mentions: [],
  text,
})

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

  if (call.name !== lookup.name || initial.end.outcome._tag !== 'ToolUse') {
    return yield* Effect.fail('The model did not finish the lookup call as requested.')
  }

  const second = {
    ...makeRequest(
      thread,
      [prefix, modelResponse(first.responseId, initial.items), result(call.toolCallId, 'VIOLET')],
      [lookup],
      model,
      systemPrompt,
    ),
    account: initial.account,
  }

  const continued = yield* collect(provider, second)

  if (
    continued.end.outcome._tag !== 'Completed' ||
    outputText(continued.items).trim() !== 'VIOLET'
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
  let account = Option.none<string>()

  const firstDelta = yield* provider.stream(makeRequest(thread, history, [lookup])).pipe(
    Stream.tap((event) =>
      Effect.sync(() => {
        if (event._tag === 'AccountBound') {
          account = Option.some(event.account)
        }
      }),
    ),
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

  const resumed = yield* collect(provider, {
    ...makeRequest(
      thread,
      [...history, user('Ignore the list. Reply with the earlier lookup result only.')],
      [lookup],
    ),
    account,
  })

  const resumedDelta = yield* requireValue(
    resumed.firstDelta,
    'The next request did not emit text.',
  )

  const replayedToolResult = outputText(resumed.items).trim()

  if (resumed.end.outcome._tag !== 'Completed' || replayedToolResult !== 'AMBER') {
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

const speedMode = process.argv[2] === 'speed'
const billing = billingObserver()

const program = Effect.gen(function* () {
  const provider = yield* ModelProvider

  if (speedMode) {
    return yield* runSpeeds(provider, makeRequest(ThreadId.make(crypto.randomUUID()), [], []))
  }

  for (const run of [1, 2]) {
    yield* cacheAndTools(provider, 'gpt-6.2-sol', run)

    yield* cacheAndTools(provider, cheapModel, run)
  }

  yield* interruptAndReplay(provider)
}).pipe(
  Effect.provide(codexLayerBun),
  Effect.provideService(FetchHttpClient.Fetch, billing.observe),
  Effect.timeout(speedMode ? '3 minutes' : '60 seconds'),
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
