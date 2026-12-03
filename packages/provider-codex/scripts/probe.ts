import { ModelProvider } from '@harness/agent-loop/model-provider'
import type { ModelRequest, ProviderEvent } from '@harness/agent-loop/model-provider'
import type { ModelMessage, ResponseItem } from '@harness/agent-loop/thread-projections'
import { ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Effect, Option, Schema, Stream } from 'effect'
import { Sse } from 'effect/encoding'
import { FetchHttpClient } from 'effect/http'

import { codexLayerBun } from '../src/provider-codex.ts'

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

const millis = (time: number) => Math.round(time * 100) / 100

const requireValue = <A>(value: A | undefined, message: string) =>
  value === undefined ? Effect.fail(message) : Effect.succeed(value)

const record = Schema.Record(Schema.String, Schema.Json)
const eventJson = Schema.decodeUnknownOption(Schema.fromJsonString(record))
const isRecord = Schema.is(record)
const billingName = /credit|billing|rate.limit|overage|charge/i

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

  const observe = async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ) => {
    const response = await fetch(input, init)

    const { status, headers, body } = response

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

    if (!body || !headers.get('content-type')?.includes('text/event-stream')) {
      return response
    }

    const parser = Sse.makeParser((event) => {
      if (event._tag !== 'Event') {
        return
      }

      const decoded = eventJson(event.data)

      if (Option.isSome(decoded) && typeof decoded.value.type === 'string') {
        const { type, ...data } = decoded.value

        if (billingName.test(type)) {
          streamSignals.add(type)
        }

        for (const field of collectSignals(data)) {
          streamSignals.add(`${type}:${field}`)
        }
      }
    })

    const decoder = new TextDecoder()

    const stream = body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          parser.feed(decoder.decode(chunk, { stream: true }))

          controller.enqueue(chunk)
        },
      }),
    )

    return new Response(stream, { status, headers })
  }

  return {
    observe: Object.assign(observe, { preconnect: fetch.preconnect }),
    snapshot: () => ({
      statusCodes,
      headerNames: [...headerNames].sort(),
      balanceSamples,
      balanceChanged: balanceSamples < 2 ? 'unknown' : balanceChanged,
      streamSignals: [...streamSignals].sort(),
    }),
  }
}

type Ended = Extract<ProviderEvent, { _tag: 'ResponseEnded' }>

const collect = Effect.fnUntraced(function* (
  provider: typeof ModelProvider.Service,
  request: ModelRequest,
) {
  const start = performance.now()
  const items: Array<ResponseItem> = []
  const toolTimes: Array<number> = []
  let firstDelta: number | undefined
  let terminal: { event: Ended; at: number } | undefined

  yield* provider.stream(request).pipe(
    Stream.runForEach((event) =>
      Effect.sync(() => {
        const now = performance.now()

        switch (event._tag) {
          case 'TextDelta':
            firstDelta ??= now - start

            break
          case 'ItemClosed':
            items.push(event.item)

            if (event.item._tag === 'ToolCall') {
              toolTimes.push(now)
            }

            break
          case 'ResponseEnded':
            terminal = { event, at: now }

            break
        }
      }),
    ),
  )

  const end = yield* requireValue(terminal, 'The request did not finish.')

  return {
    end: end.event,
    toolToEndMs: toolTimes.map((time) => millis(end.at - time)),
    firstDelta,
    items,
  }
})

const inputTokens = ({ usage }: Ended) => usage.input + usage.cacheWrite + usage.cacheRead

const outputText = (items: ReadonlyArray<ResponseItem>) =>
  items
    .flatMap((item) => (item._tag === 'AssistantText' ? [item.text] : []))
    .join('')
    .trim()

const cacheAndTools = Effect.fnUntraced(function* (
  provider: typeof ModelProvider.Service,
  model: string,
  run: number,
) {
  const thread = ThreadId.make(crypto.randomUUID())

  const rows = Array.from(
    { length: 210 },
    (_, i) => `Shelf ${i}: inventory item ${17 * i + 11}, quantity ${29 * i + 5}.`,
  ).join('\n')

  const systemPrompt = `Synthetic inventory fixture ${crypto.randomUUID()}\n${rows}\nReturn only the lookup result.`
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

const billing = billingObserver()

const program = Effect.gen(function* () {
  const provider = yield* ModelProvider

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

report('billing', billing.snapshot())

if (outcome._tag === 'Failure') {
  process.stderr.write(`${outcome.failure}\n`)

  process.exitCode = 1
}
