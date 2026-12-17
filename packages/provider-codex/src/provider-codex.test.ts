import { expect, test } from 'bun:test'

import { ModelProvider, modelRouterLayer } from '@harness/agent-loop/model-provider'
import type { ModelRequest } from '@harness/agent-loop/model-provider'
import { ResponseId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Deferred, Duration, Effect, Fiber, Option, Queue, Redacted, Result, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import { imageAttachment, imageUpload } from '../../agent-loop/src/attachment.fixture.ts'
import { ChatGptAuth } from './chatgpt-auth.ts'
import { ChatGptAccountId, CredentialStore } from './credential-store.ts'
import {
  accessToken,
  backendLayer,
  call,
  execute,
  frame,
  item,
  message,
  request,
  requestJson,
  sse,
  addAccount,
  terminal,
  text,
} from './provider-codex.fixture.ts'
import type { Endpoint } from './provider-codex.fixture.ts'

const collect = (provider: typeof ModelProvider.Service, input = request) =>
  Stream.runCollect(provider.stream(input))

const runRequest = (respond: Endpoint, input = request) =>
  Effect.gen(function* () {
    return yield* collect(yield* ModelProvider, input).pipe(Effect.result)
  }).pipe(Effect.provide(backendLayer(respond)))

const invoke = (respond: Endpoint, input = request) => execute(runRequest(respond, input))

test.each([
  ['0', 0],
  ['0.01', 1],
  ['99.99', 99],
  ['100', 100],
])(
  'reports %s quota as %s without rounding across a boundary',
  async (wirePercent, usedPercent) => {
    const response = sse(terminal)

    response.headers.set('x-codex-primary-used-percent', wirePercent)

    response.headers.set('x-codex-primary-window-minutes', '300')

    response.headers.set('x-codex-primary-reset-at', '7200')

    expect(await invoke(() => Effect.succeed(response))).toMatchObject({
      _tag: 'Success',
      success: [
        {
          _tag: 'QuotaObserved',
          observation: {
            provider: 'Codex',
            account: 'acct-fixture',
            window: 300,
            usedPercent,
            resetsAt: 7_200_000,
          },
        },
        { _tag: 'ResponseEnded' },
      ],
    })
  },
)

const wireRequestAtSpeed = async (speed: ModelRequest['speed']) => {
  const bodies: Array<unknown> = []

  const backend = backendLayer((incoming) =>
    requestJson(incoming).pipe(
      Effect.tap((body) => Effect.sync(() => bodies.push(body))),
      Effect.as(sse(terminal)),
    ),
  )

  await execute(
    Effect.gen(function* () {
      return yield* collect(yield* ModelProvider, {
        ...request,
        model: 'gpt-6.2-sol',
        thinking: 'low',
        speed,
      })
    }).pipe(Effect.provide(modelRouterLayer([backend]))),
  )

  return bodies
}

test.each([
  ['fast', 'priority'],
  ['ultrafast', 'ultrafast'],
] as const)('sends the %s speed as service tier %s', async (speed, service_tier) => {
  expect(await wireRequestAtSpeed(speed)).toMatchObject([{ service_tier }])
})

test('omits the service tier at standard speed', async () => {
  const bodies = await wireRequestAtSpeed('standard')

  expect(bodies).toHaveLength(1)
  expect(bodies[0]).not.toHaveProperty('service_tier')
})

const encoder = new TextEncoder()

const chunked = (data: string) =>
  sse(
    new ReadableStream<Uint8Array>({
      start(controller) {
        const bytes = encoder.encode(data)
        const split = bytes.indexOf(0xc3) + 1

        controller.enqueue(bytes.slice(0, split))

        controller.enqueue(bytes.slice(split))

        controller.close()
      },
    }),
  )

test('streams text, signed reasoning, multiple closed tool calls and one terminal usage event', async () => {
  const data = [
    frame('response.output_text.delta', { output_index: 0, delta: 'Café' }),
    item({ type: 'future_output_item' }),
    frame('response.output_item.done', {
      output_index: 0,
      item: {
        type: 'message',
        content: [{ type: 'future_message_part' }, { type: 'output_text', text: 'Café' }],
      },
    }),
    item({
      type: 'reasoning',
      summary: [
        { type: 'future_summary_part' },
        { type: 'summary_text', text: 'Check both values.' },
      ],
      encrypted_content: 'encrypted-fixture',
    }),
    call('call_left', '{"side":"left"}'),
    call('call_right', '{"side":"right"}'),
    terminal,
    terminal,
  ].join('')

  expect(await invoke(() => Effect.succeed(chunked(data)))).toMatchObject({
    _tag: 'Success',
    success: [
      { _tag: 'TextDelta', text: 'Café', itemIndex: 0 },
      { _tag: 'ItemClosed', item: { _tag: 'AssistantText', text: 'Café' }, itemIndex: 0 },
      {
        _tag: 'ItemClosed',
        item: {
          _tag: 'Reasoning',
          text: 'Check both values.',
          signature: { model: 'gpt-6-luna', value: 'encrypted-fixture' },
        },
      },
      {
        _tag: 'ItemClosed',
        item: {
          _tag: 'ToolCall',
          name: 'lookup',
          toolCallId: 'call_left',
          arguments: { side: 'left' },
        },
      },
      {
        _tag: 'ItemClosed',
        item: {
          _tag: 'ToolCall',
          name: 'lookup',
          toolCallId: 'call_right',
          arguments: { side: 'right' },
        },
      },
      {
        _tag: 'ResponseEnded',
        outcome: { _tag: 'ToolUse' },
        usage: { input: 275, output: 71, cacheRead: 210, cacheWrite: 15 },
      },
    ],
  })
})

test('completes a response without reported usage', async () => {
  const data = message('Done') + frame('response.completed', { response: { status: 'completed' } })

  expect(await invoke(() => Effect.succeed(sse(data)))).toMatchObject({
    _tag: 'Success',
    success: [
      { _tag: 'ItemClosed', item: { _tag: 'AssistantText', text: 'Done' } },
      {
        _tag: 'ResponseEnded',
        outcome: { _tag: 'Completed' },
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
    ],
  })
})

test('replays known assistant phases and omits unrecognized or absent phases without dropping text', async () => {
  const output = [
    item({ type: 'message', phase: 'commentary', content: [{ type: 'output_text', text: 'A' }] }),
    item({
      type: 'message',
      phase: 'partial_answer',
      content: [{ type: 'output_text', text: 'B' }],
    }),
    item({ type: 'message', phase: 'future', content: [{ type: 'output_text', text: 'C' }] }),
    item({ type: 'message', phase: null, content: [{ type: 'output_text', text: 'D' }] }),
    message('E'),
    item({ type: 'message', phase: 'final_answer', content: [{ type: 'output_text', text: 'F' }] }),
    terminal,
  ].join('')

  const requests: Array<unknown> = []

  const backend = backendLayer((incoming) =>
    requestJson(incoming).pipe(
      Effect.map((body) => {
        requests.push(body)

        return sse(requests.length === 1 ? output : terminal)
      }),
    ),
  )

  const history = await execute(
    Effect.gen(function* () {
      const provider = yield* ModelProvider
      const events = yield* collect(provider)
      const items = events.flatMap((event) => (event._tag === 'ItemClosed' ? [event.item] : []))

      yield* collect(provider, {
        ...request,
        responseId: ResponseId.make('follow-up'),
        messages: [{ _tag: 'ModelResponse', responseId: request.responseId, items }],
      })

      return items
    }).pipe(Effect.provide(backend)),
  )

  expect(history).toEqual([
    { _tag: 'AssistantText', phase: 'Commentary', text: 'A' },
    { _tag: 'AssistantText', phase: 'PartialAnswer', text: 'B' },
    { _tag: 'AssistantText', text: 'C' },
    { _tag: 'AssistantText', text: 'D' },
    { _tag: 'AssistantText', text: 'E' },
    { _tag: 'AssistantText', phase: 'FinalAnswer', text: 'F' },
  ])

  expect(requests[1]).toHaveProperty('input', [
    { role: 'developer', content: 'Test prompt' },
    { role: 'assistant', phase: 'commentary', content: [{ type: 'output_text', text: 'A' }] },
    { role: 'assistant', phase: 'partial_answer', content: [{ type: 'output_text', text: 'B' }] },
    { role: 'assistant', content: [{ type: 'output_text', text: 'C' }] },
    { role: 'assistant', content: [{ type: 'output_text', text: 'D' }] },
    { role: 'assistant', content: [{ type: 'output_text', text: 'E' }] },
    { role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'F' }] },
  ])
})

test.each([
  ['without any closed item', ''],
  [
    'after a different message closes',
    frame('response.output_text.delta', { output_index: 1, delta: 'Keep me' }) +
      frame('response.output_item.done', {
        output_index: 1,
        item: { type: 'message', content: [{ type: 'output_text', text: 'Keep me' }] },
      }),
  ],
])('rejects completion with unclosed text %s', async (_name, closed) => {
  const data =
    frame('response.output_text.delta', { output_index: 0, delta: 'Lost text' }) + closed + terminal

  expect(await invoke(() => Effect.succeed(sse(data)))).toMatchObject({
    _tag: 'Failure',
    failure: { _tag: 'ProviderError', reason: 'InvalidResponse' },
  })
})

test('replays only the same model signature and preserves foreign call IDs on both items', async () => {
  const foreign = ToolCallId.make('toolu_cross')

  const input: ModelRequest = {
    ...request,
    thinking: 'xhigh',
    messages: [
      ...request.messages,
      {
        _tag: 'ModelResponse',
        responseId: request.responseId,
        items: [
          {
            _tag: 'Reasoning',
            text: 'Codex summary',
            signature: { model: 'gpt-6-luna', value: 'encrypted-own' },
          },
          {
            _tag: 'Reasoning',
            text: 'Other Codex summary',
            signature: { model: 'gpt-6-sol', value: 'encrypted-other' },
          },
          {
            _tag: 'Reasoning',
            text: 'Claude summary',
            signature: { model: 'claude-haiku-5-5', value: 'signature-claude' },
          },
          { _tag: 'ToolCall', name: 'lookup', toolCallId: foreign, arguments: { search: 'blue' } },
        ],
      },
      {
        _tag: 'ToolResult',
        toolCallId: foreign,
        outcome: { _tag: 'Completed', content: { value: 'blue' } },
      },
    ],
  }

  const sent: Array<{ body: unknown; session: string | null }> = []

  const layer = backendLayer((incoming) =>
    requestJson(incoming).pipe(
      Effect.map((body) => {
        sent.push({ body, session: incoming.headers.get('session-id') })

        return sse(terminal)
      }),
    ),
  )

  await execute(
    Effect.gen(function* () {
      const provider = yield* ModelProvider

      yield* collect(provider, input)

      yield* collect(provider, { ...input, responseId: ResponseId.make('another-response') })

      yield* collect(provider, { ...input, threadId: ThreadId.make('another-thread') })
    }).pipe(Effect.provide(layer)),
  )

  expect(sent[0]).toMatchObject({
    body: {
      model: 'gpt-6-luna',
      store: false,
      reasoning: { effort: 'xhigh' },
      input: [
        { role: 'developer', content: 'Test prompt' },
        { role: 'user', content: 'Look up a value.' },
        {
          type: 'reasoning',
          encrypted_content: 'encrypted-own',
          summary: [{ type: 'summary_text', text: 'Codex summary' }],
        },
        { role: 'assistant', content: [{ type: 'output_text', text: 'Other Codex summary' }] },
        { role: 'assistant', content: [{ type: 'output_text', text: 'Claude summary' }] },
        {
          type: 'function_call',
          call_id: 'toolu_cross',
          name: 'lookup',
          arguments: '{"search":"blue"}',
          status: 'completed',
        },
        { type: 'function_call_output', call_id: 'toolu_cross', output: '{"value":"blue"}' },
      ],
    },
  })

  expect(sent[0]?.body).not.toHaveProperty('instructions')
  expect(JSON.stringify(sent[0]?.body)).not.toMatch(/encrypted-other|signature-claude/)

  const session = sent[0]?.session

  expect(session).toMatch(/^[a-f0-9]{64}$/)
  expect(sent[0]?.body).toMatchObject({ prompt_cache_key: session })
  expect(sent[1]).toEqual(sent[0])
  expect(sent[2]?.session).not.toBe(session)
})

test.each([
  ['failed', { _tag: 'Failed', message: 'Lookup denied' }, 'Tool failed: Lookup denied'],
  ['cancelled', { _tag: 'Cancelled' }, 'The tool call was cancelled.'],
  [
    'not run after restart',
    { _tag: 'NotRunAfterRestart' },
    'Restart stopped the tool before it ran.',
  ],
  [
    'interrupted by restart',
    { _tag: 'InterruptedByRestart' },
    'Restart interrupted the tool. It may have partly run, and a command process may still be running.',
  ],
] as const)(
  'replays the %s tool outcome with its original call ID',
  async (_name, outcome, output) => {
    const toolCallId = ToolCallId.make('toolu_replay')

    const input: ModelRequest = {
      ...request,
      messages: [
        {
          _tag: 'ModelResponse',
          responseId: request.responseId,
          items: [{ _tag: 'ToolCall', name: 'lookup', toolCallId, arguments: {} }],
        },
        { _tag: 'ToolResult', toolCallId, outcome },
      ],
    }

    const sent: Array<unknown> = []

    await invoke(
      (incoming) =>
        requestJson(incoming).pipe(
          Effect.map((body) => {
            sent.push(body)

            return sse(terminal)
          }),
        ),
      input,
    )

    expect(sent).toMatchObject([
      {
        input: [
          { role: 'developer', content: 'Test prompt' },
          { type: 'function_call', call_id: 'toolu_replay' },
          { type: 'function_call_output', call_id: 'toolu_replay', output },
        ],
      },
    ])
  },
)

test('aborts the HTTP request when a pending stream is interrupted', async () => {
  const signal = await execute(
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>()
      const aborted = yield* Deferred.make<boolean>()

      const layer = backendLayer((incoming) =>
        Effect.succeed(
          sse(
            new ReadableStream<Uint8Array>({
              start(controller) {
                incoming.signal.addEventListener(
                  'abort',
                  () => Deferred.doneUnsafe(aborted, Effect.succeed(incoming.signal.aborted)),
                  { once: true },
                )

                controller.enqueue(encoder.encode(text('open')))
              },
            }),
          ),
        ),
      )

      return yield* Effect.gen(function* () {
        const provider = yield* ModelProvider

        const reading = yield* provider.stream(request).pipe(
          Stream.runForEach(() => Deferred.succeed(started, undefined)),
          Effect.forkScoped,
        )

        yield* Deferred.await(started)

        yield* Fiber.interrupt(reading)

        return yield* Deferred.await(aborted)
      }).pipe(Effect.scoped, Effect.provide(layer))
    }),
  )

  expect(signal).toBe(true)
})

test('fails and aborts when ChatGPT does not send headers within the connect deadline', async () => {
  const observed = await execute(
    Effect.gen(function* () {
      const connecting = yield* Deferred.make<AbortSignal>()

      const reading = yield* runRequest((incoming) =>
        Deferred.succeed(connecting, incoming.signal).pipe(Effect.andThen(Effect.never)),
      ).pipe(Effect.forkChild)

      const signal = yield* Deferred.await(connecting)

      yield* TestClock.adjust('30 seconds')

      const result = yield* Fiber.join(reading)

      return { result, aborted: signal.aborted }
    }),
  )

  expect(observed).toMatchObject({
    result: { _tag: 'Failure', failure: { _tag: 'ProviderError', reason: 'TransportFailed' } },
    aborted: true,
  })
})

test('resets the timeout on stream activity and aborts after two minutes of silence', async () => {
  const observed = await execute(
    Effect.gen(function* () {
      const frames = yield* Queue.unbounded<string>()
      const deltas = yield* Queue.unbounded<string>()
      const connected = yield* Deferred.make<AbortSignal>()

      const body = yield* Stream.fromQueue(frames).pipe(
        Stream.map((value) => encoder.encode(value)),
        Stream.toReadableStreamEffect(),
      )

      const layer = backendLayer((incoming) =>
        Deferred.succeed(connected, incoming.signal).pipe(Effect.as(sse(body))),
      )

      const reading = yield* Effect.gen(function* () {
        const provider = yield* ModelProvider

        return yield* provider.stream(request).pipe(
          Stream.runForEach((event) =>
            event._tag === 'TextDelta' ? Queue.offer(deltas, event.text) : Effect.void,
          ),
          Effect.result,
        )
      }).pipe(Effect.provide(layer), Effect.forkChild)

      const signal = yield* Deferred.await(connected)

      yield* Queue.offer(frames, text('first'))

      const first = yield* Queue.take(deltas)

      yield* TestClock.adjust('90 seconds')

      yield* Queue.offer(frames, text('second'))

      const second = yield* Queue.take(deltas)

      yield* TestClock.adjust('119 seconds')

      const open = reading.pollUnsafe() === undefined

      yield* TestClock.adjust('1 second')

      const result = yield* Fiber.join(reading)

      return { first, second, open, result, aborted: signal.aborted }
    }),
  )

  expect(observed).toMatchObject({
    first: 'first',
    second: 'second',
    open: true,
    result: { _tag: 'Failure', failure: { _tag: 'ProviderError', reason: 'InactivityTimeout' } },
    aborted: true,
  })
})

test('keeps the HTTP status classification when the error body stalls', async () => {
  const observed = await execute(
    Effect.gen(function* () {
      const waiting = yield* Deferred.make<void>()

      const body = yield* Stream.fromEffect(
        Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Effect.never)),
      ).pipe(Stream.toReadableStreamEffect())

      const reading = yield* runRequest(() =>
        Effect.succeed(new Response(body, { status: 503 })),
      ).pipe(Effect.forkChild)

      yield* Deferred.await(waiting)

      yield* TestClock.adjust('30 seconds')

      return yield* Fiber.join(reading)
    }),
  )

  expect(observed).toMatchObject({
    _tag: 'Failure',
    failure: { _tag: 'ProviderError', reason: 'ProviderFailed' },
  })
})

const renewedToken = accessToken('acct-fixture')

const refreshScenario = (retry: Response, replacement = renewedToken) => {
  const requests: Array<{
    authorization: string | null
    account: string | null
    body: unknown
    signal: AbortSignal
  }> = []

  const grants: Array<string> = []

  const respond = Effect.fnUntraced(function* (incoming: Request) {
    if (incoming.url === 'https://auth.openai.com/oauth/token') {
      const grant = yield* Effect.promise(() => incoming.text())

      grants.push(new URLSearchParams(grant).get('refresh_token') ?? '')

      return Response.json({
        access_token: replacement,
        refresh_token: 'rotated-refresh',
        expires_in: 600,
      })
    }

    requests.push({
      authorization: incoming.headers.get('authorization'),
      account: incoming.headers.get('chatgpt-account-id'),
      body: yield* requestJson(incoming),
      signal: incoming.signal,
    })

    return requests.length === 1 ? new Response(null, { status: 401 }) : retry
  })

  return { respond, requests, grants }
}

const timedResponse = (first: string, last = terminal) =>
  execute(
    Effect.gen(function* () {
      const frames = yield* Queue.unbounded<string>()

      const body = yield* Stream.fromQueue(frames).pipe(
        Stream.encodeText,
        Stream.toReadableStreamEffect(),
      )

      const retry = sse(body)

      retry.headers.set('x-codex-primary-used-percent', '5')

      retry.headers.set('x-codex-primary-window-minutes', '300')

      retry.headers.set('x-codex-primary-reset-at', '7200')

      const { respond } = refreshScenario(retry)

      const backend = backendLayer((incoming) =>
        TestClock.adjust('20 millis').pipe(Effect.andThen(respond(incoming))),
      )

      return yield* Stream.unwrap(
        Effect.map(ModelProvider, (provider) =>
          provider.stream({ ...request, account: Option.none() }),
        ),
      ).pipe(
        Stream.tap((event) => {
          switch (event._tag) {
            case 'QuotaObserved':
              return TestClock.adjust('13 millis').pipe(Effect.andThen(Queue.offer(frames, first)))
            case 'ItemClosed':
              return TestClock.adjust('45 millis').pipe(Effect.andThen(Queue.offer(frames, last)))
            default:
              return Effect.void
          }
        }),
        Stream.runCollect,
        Effect.provide(backend),
      )
    }),
  )

test('times text from the first delta even when another item streams later', async () => {
  const events = await timedResponse(
    text('one') + message('one'),
    text('two') + message('two') + terminal,
  )

  expect(events.at(-1)).toMatchObject({
    _tag: 'ResponseEnded',
    timing: { timeToFirstTokenMs: 33, generationMs: 45 },
  })
})

test.each([
  'response.reasoning_summary_text.delta',
  'response.function_call_arguments.delta',
  'response.custom_tool_call_input.delta',
])('times %s on the successful attempt without exposing it as text', async (type) => {
  const events = await timedResponse(frame(type, { delta: 'x' }) + call('a', '{}'))

  expect(events).toMatchObject([
    { _tag: 'AccountBound' },
    { _tag: 'QuotaObserved' },
    { _tag: 'ItemClosed' },
    { _tag: 'ResponseEnded', timing: { timeToFirstTokenMs: 33, generationMs: 45 } },
  ])
})

test.each([
  ['only a closed item', message('ok')],
  ['an empty delta', text('') + message('ok')],
  ['a buffered response', text('ok') + message('ok') + terminal],
])('omits timing for %s despite time spent consuming the item', async (_name, first) => {
  const events = await timedResponse(first)

  expect(events.at(-1)).toMatchObject({ _tag: 'ResponseEnded' })
  expect(events.at(-1)).not.toHaveProperty('timing')
})

test('refreshes a still-valid credential on HTTP 401 and replays the same request', async () => {
  const { respond, requests, grants } = refreshScenario(sse(terminal))

  expect(await invoke(respond)).toMatchObject({
    _tag: 'Success',
    success: [{ _tag: 'ResponseEnded' }],
  })

  expect(grants).toEqual(['initial-refresh'])

  expect(requests.map(({ authorization, account }) => [authorization, account])).toEqual([
    ['Bearer valid-by-expiry', 'acct-fixture'],
    [`Bearer ${renewedToken}`, 'acct-fixture'],
  ])

  expect(requests[1]?.body).toEqual(requests[0]?.body)
  expect(requests.map(({ signal }) => signal.aborted)).toEqual([true, true])
})

test('interrupts a stream waiting for a 401 refresh and still saves the rotation', async () => {
  const observed = await execute(
    Effect.gen(function* () {
      const refreshing = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const { respond, requests } = refreshScenario(sse(terminal))

      const backend = backendLayer((incoming) =>
        incoming.url === 'https://auth.openai.com/oauth/token'
          ? Deferred.succeed(refreshing, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.andThen(respond(incoming)),
            )
          : respond(incoming),
      )

      return yield* Effect.gen(function* () {
        const provider = yield* ModelProvider
        const auth = yield* ChatGptAuth
        const store = yield* CredentialStore
        const reading = yield* collect(provider).pipe(Effect.forkChild)

        yield* Deferred.await(refreshing)

        const interrupt = yield* Fiber.interrupt(reading).pipe(
          Effect.forkChild({ startImmediately: true }),
        )

        yield* TestClock.adjust('1 second')

        const cancelledWhileRefreshing = interrupt.pollUnsafe() !== undefined

        yield* Deferred.succeed(release, undefined)

        yield* Fiber.join(interrupt)

        yield* auth.credential

        const saved = yield* store.get(ChatGptAccountId.make('acct-fixture'))

        return {
          cancelledWhileRefreshing,
          attempts: requests.length,
          savedRefresh: Option.map(saved, (credential) => Redacted.value(credential.refreshToken)),
        }
      }).pipe(Effect.provide(backend))
    }),
  )

  expect(observed).toEqual({
    cancelledWhileRefreshing: true,
    attempts: 1,
    savedRefresh: Option.some('rotated-refresh'),
  })
})

test('keeps a bodyless second HTTP 401 terminal', async () => {
  const { respond, requests, grants } = refreshScenario(new Response(null, { status: 401 }))

  expect(await invoke(respond)).toMatchObject({
    _tag: 'Failure',
    failure: {
      _tag: 'ProviderError',
      reason: 'ProviderUnavailable',
      message: expect.stringContaining('(HTTP 401)'),
    },
  })

  expect(grants).toEqual(['initial-refresh'])
  expect(requests).toHaveLength(2)
})

test.each([
  ['rate_limit_exceeded', '(HTTP 401: rate_limit_exceeded)'],
  ['unsafe code value', '(HTTP 401)'],
  [null, '(HTTP 401)'],
])('keeps a second HTTP 401 terminal and reports only a safe code (%s)', async (code, detail) => {
  const retry = Response.json(
    { error: { code, message: 'Private provider details' } },
    { status: 401, headers: { 'retry-after': '1' } },
  )

  const { respond, requests, grants } = refreshScenario(retry)

  const result = await invoke(respond)

  expect(result).toMatchObject({
    _tag: 'Failure',
    failure: {
      _tag: 'ProviderError',
      reason: 'ProviderUnavailable',
      message: expect.stringContaining(detail),
    },
  })

  expect(result).not.toHaveProperty('failure.retryAfter')

  expect(result).not.toMatchObject({
    failure: { message: expect.stringContaining('Private provider details') },
  })

  expect(grants).toEqual(['initial-refresh'])
  expect(requests).toHaveLength(2)
})

test('reports SignedOut without replaying when 401 recovery rejects the refresh token', async () => {
  const requests: Array<string> = []
  const oauth = 'https://auth.openai.com/oauth/token'

  const observed = await invoke((incoming) =>
    Effect.sync(() => {
      requests.push(incoming.url)

      return incoming.url === oauth
        ? Response.json({ error: 'invalid_grant' }, { status: 400 })
        : new Response(null, { status: 401 })
    }),
  )

  expect(Result.isFailure(observed) ? observed.failure.reason : undefined).toBe('SignedOut')
  expect(requests).toEqual(['https://chatgpt.com/backend-api/codex/responses', oauth])
})

test('stops the run without a replay when 401 recovery finds another ChatGPT account', async () => {
  const { respond, requests } = refreshScenario(sse(terminal), accessToken('acct-other'))

  expect(await invoke(respond)).toMatchObject({
    _tag: 'Failure',
    failure: { _tag: 'ProviderError', reason: 'AccountChanged' },
  })

  expect(requests).toHaveLength(1)
})

test('reports a bare HTTP 429 as rate limited without retrying', async () => {
  const requests: Array<string> = []

  const result = await invoke((incoming) =>
    Effect.sync(() => {
      requests.push(incoming.url)

      return new Response(null, { status: 429 })
    }),
  )

  expect(result).toMatchObject({
    _tag: 'Failure',
    failure: { _tag: 'ProviderError', reason: 'RateLimited' },
  })

  expect(requests).toEqual(['https://chatgpt.com/backend-api/codex/responses'])
})

test.each([
  ['usage_not_included', 'ProviderUnavailable'],
  ['usage_limit_reached', 'UsageLimitReached'],
  ['insufficient_quota', 'UsageLimitReached'],
  ['billing_hard_limit_reached', 'UsageLimitReached'],
  ['rate_limit_exceeded', 'RateLimited'],
  ['context_length_exceeded', 'ContextOverflow'],
  ['request_timeout', 'StreamFailed'],
] as const)('maps the stream failure %s to %s', async (code, reason) => {
  const data = frame('response.failed', { response: { error: { code } } })

  expect(await invoke(() => Effect.succeed(sse(data)))).toMatchObject({
    _tag: 'Failure',
    failure: { _tag: 'ProviderError', reason },
  })
})

const requestedWait = (wait: string) =>
  runRequest(() =>
    Effect.succeed(new Response(null, { status: 429, headers: { 'retry-after': wait } })),
  ).pipe(
    Effect.map((result) =>
      Result.isFailure(result) ? [result.failure.reason, result.failure.retryAfter] : [],
    ),
  )

test('reports the seconds that a rejected request asks to wait', async () => {
  const results = await execute(
    Effect.forEach(['7', '0', '61', 'Wed, 21 Oct 2026 07:28:00 GMT'], requestedWait),
  )

  expect(results).toEqual([
    ['RateLimited', Duration.seconds(7)],
    ['RateLimited', Duration.zero],
    ['RateLimited', Duration.seconds(61)],
    ['RateLimited', undefined],
  ])
})

test('reports a usage limit on HTTP 429 as a reached usage limit', async () => {
  const response = Response.json({ error: { type: 'usage_limit_reached' } }, { status: 429 })

  expect(await invoke(() => Effect.succeed(response))).toMatchObject({
    _tag: 'Failure',
    failure: { _tag: 'ProviderError', reason: 'UsageLimitReached' },
  })
})

test('reports the HTTP plan-access type over an unknown code and HTTP 429', async () => {
  const response = Response.json(
    { error: { type: 'usage_not_included', code: 'codex_plan_restricted' } },
    { status: 429 },
  )

  expect(await invoke(() => Effect.succeed(response))).toMatchObject({
    _tag: 'Failure',
    failure: { _tag: 'ProviderError', reason: 'ProviderUnavailable' },
  })
})

test.each([
  [
    'response.failed',
    { response: { error: { code: 'codex_plan_restricted', type: 'usage_not_included' } } },
  ],
  [
    'error',
    { code: 'codex_error', error: { code: 'codex_plan_restricted', type: 'usage_not_included' } },
  ],
] as const)('reports the SSE plan-access type over an unknown code in %s', async (type, fields) => {
  expect(await invoke(() => Effect.succeed(sse(frame(type, fields))))).toMatchObject({
    _tag: 'Failure',
    failure: { _tag: 'ProviderError', reason: 'ProviderUnavailable' },
  })
})

const rejectPng = () =>
  Effect.succeed(
    sse(
      frame('error', {
        error: {
          message:
            'input_image image_url could not parse image: Format error decoding Png: ChunkType { type: a-pn, critical: false, private: true, reserved: true, safecopy: true } chunk appeared before IHDR chunk',
          type: 'invalid_request_error',
          param: null,
          code: null,
        },
      }),
    ),
  )

test('reports the captured Codex PNG decode frame as an image rejection only for image requests', async () => {
  expect(
    await invoke(rejectPng, {
      ...request,
      messages: [
        {
          _tag: 'UserMessage',
          text: 'Read the image.',
          attachments: [imageAttachment],
          mentions: [],
        },
      ],
      readAttachment: () => Effect.succeed(imageUpload.bytes),
    }),
  ).toMatchObject({ _tag: 'Failure', failure: { reason: 'ImageRejected' } })

  expect(await invoke(rejectPng)).toMatchObject({
    _tag: 'Failure',
    failure: { reason: 'StreamFailed' },
  })
})

test('sends an image without text as an image part alone', async () => {
  const bodies: Array<unknown> = []

  const backend = backendLayer((incoming) =>
    requestJson(incoming).pipe(
      Effect.tap((body) => Effect.sync(() => bodies.push(body))),
      Effect.as(sse(terminal)),
    ),
  )

  await execute(
    Effect.gen(function* () {
      return yield* collect(yield* ModelProvider, {
        ...request,
        messages: [{ _tag: 'UserMessage', text: '', attachments: [imageAttachment], mentions: [] }],
        readAttachment: () => Effect.succeed(imageUpload.bytes),
      })
    }).pipe(Effect.provide(modelRouterLayer([backend]))),
  )

  expect(bodies).toMatchObject([
    {
      input: [
        { role: 'developer' },
        {
          role: 'user',
          content: [
            {
              type: 'input_image',
              image_url: `data:image/png;base64,${imageUpload.bytes.toString('base64')}`,
            },
          ],
        },
      ],
    },
  ])
})

test.each([
  ['malformed SSE data', 'data: {bad json}\r\n\r\n'],
  ['a malformed known item', item({ type: 'message' })],
  ['a malformed known text part', item({ type: 'message', content: [{ type: 'output_text' }] })],
  [
    'a malformed known summary part',
    item({ type: 'reasoning', summary: [{ type: 'summary_text' }] }),
  ],
])('keeps a closed item and fails on %s without waiting for EOF', async (_name, malformed) => {
  const closed: Array<unknown> = []

  const layer = backendLayer(() =>
    Effect.succeed(
      sse(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(item({ type: 'future_output_item' }) + message('Keep me') + malformed),
            )
          },
        }),
      ),
    ),
  )

  const result = await execute(
    Effect.gen(function* () {
      const provider = yield* ModelProvider

      return yield* provider.stream(request).pipe(
        Stream.runForEach((event) => Effect.sync(() => closed.push(event))),
        Effect.result,
      )
    }).pipe(Effect.provide(layer)),
  )

  expect(closed).toEqual([{ _tag: 'ItemClosed', item: { _tag: 'AssistantText', text: 'Keep me' } }])

  expect(result).toMatchObject({
    _tag: 'Failure',
    failure: { _tag: 'ProviderError', reason: 'InvalidResponse' },
  })
})

test('emits closed text before failing when EOF arrives without a terminal event', async () => {
  const events: Array<unknown> = []

  const result = await execute(
    Effect.gen(function* () {
      const provider = yield* ModelProvider

      return yield* provider.stream(request).pipe(
        Stream.runForEach((event) => Effect.sync(() => events.push(event))),
        Effect.result,
      )
    }).pipe(Effect.provide(backendLayer(() => Effect.succeed(sse(message('Keep me')))))),
  )

  expect(events).toEqual([{ _tag: 'ItemClosed', item: { _tag: 'AssistantText', text: 'Keep me' } }])

  expect(result).toMatchObject({
    _tag: 'Failure',
    failure: { _tag: 'ProviderError', reason: 'MissingResponseEnd' },
  })
})

test('keeps closed text but discards an incomplete tool call on an output limit', async () => {
  const result = await invoke(() =>
    Effect.succeed(
      sse(
        [
          item({
            type: 'message',
            status: 'incomplete',
            content: [{ type: 'output_text', text: 'The first two results are' }],
          }),
          item({
            type: 'function_call',
            call_id: 'call_partial',
            name: 'lookup',
            arguments: '{',
            status: 'incomplete',
          }),
          frame('response.incomplete', {
            response: {
              status: 'incomplete',
              incomplete_details: { reason: 'max_output_tokens' },
              usage: { input_tokens: 21, output_tokens: 4 },
            },
          }),
        ].join(''),
      ),
    ),
  )

  expect(result).toMatchObject({
    _tag: 'Success',
    success: [
      { _tag: 'ItemClosed', item: { _tag: 'AssistantText', text: 'The first two results are' } },
      { _tag: 'ResponseEnded', outcome: { _tag: 'OutputLimit' }, usage: { input: 21, output: 4 } },
    ],
  })
})

test('does not emit an incomplete custom tool call even when its source is valid JavaScript', async () => {
  const partial = item({
    type: 'custom_tool_call',
    call_id: 'call_prefix',
    name: 'exec',
    input: 'text("This prefix parses");',
    status: 'incomplete',
  })

  const ended = frame('response.incomplete', {
    response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } },
  })

  expect(await invoke(() => Effect.succeed(sse(partial + ended)))).toMatchObject({
    _tag: 'Success',
    success: [{ _tag: 'ResponseEnded', outcome: { _tag: 'OutputLimit' } }],
  })
})

test.each([
  ['interrupted', { _tag: 'Interrupted' }],
  ['cancelled', { _tag: 'Interrupted' }],
  ['reasoning_deadline_exceeded', { _tag: 'DeadlineExpired' }],
  ['deadline_exceeded', { _tag: 'DeadlineExpired' }],
  ['deadline_expired', { _tag: 'DeadlineExpired' }],
  ['content_filter', { _tag: 'Refusal' }],
  ['refusal', { _tag: 'Refusal' }],
  ['stop_sequence', { _tag: 'Unknown', reason: 'stop_sequence' }],
  ['invalid_recipient', { _tag: 'Unknown', reason: 'invalid_recipient' }],
  ['private provider details', { _tag: 'Unknown' }],
  ['private-provider-value', { _tag: 'Unknown' }],
  ['x'.repeat(65), { _tag: 'Unknown' }],
  [null, { _tag: 'Unknown' }],
] as const)('distinguishes incomplete reason %s from an output limit', async (reason, outcome) => {
  const data = frame('response.incomplete', { response: { incomplete_details: { reason } } })

  const events = Result.getOrThrow(await invoke(() => Effect.succeed(sse(data))))

  expect(events).toEqual([
    { _tag: 'ResponseEnded', outcome, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
  ])
})

test.each([
  ['response.incomplete', { response: {} }, 'Unknown'],
  ['response.done', { response: { status: 'incomplete', incomplete_details: {} } }, 'Unknown'],
  ['response.done', { response: { incomplete_details: { reason: 'future' } } }, 'Unknown'],
  ['response.done', { response: { status: 'cancelled' } }, 'Interrupted'],
  ['response.cancelled', { response: {} }, 'Interrupted'],
  ['response.interrupted', { response: {} }, 'Interrupted'],
  ['response.failed', { response: { error: { code: 'deadline_exceeded' } } }, 'DeadlineExpired'],
  [
    'response.done',
    { response: { status: 'failed', error: { type: 'content_filter' } } },
    'Refusal',
  ],
  ['error', { code: 'content_policy_violation' }, 'Refusal'],
] as const)('ends %s as %j with outcome %s', async (type, fields, tag) => {
  const data = frame(type, fields)

  expect(await invoke(() => Effect.succeed(sse(data)))).toMatchObject({
    _tag: 'Success',
    success: [{ _tag: 'ResponseEnded', outcome: { _tag: tag } }],
  })
})

test('keeps closed refusal text and usage without treating a refusal as completion', async () => {
  const data = [
    frame('response.refusal.delta', { delta: 'No' }),
    item({ type: 'message', phase: 'final_answer', content: [{ type: 'refusal', refusal: 'No' }] }),
    terminal,
  ].join('')

  expect(await invoke(() => Effect.succeed(sse(data)))).toMatchObject({
    _tag: 'Success',
    success: [
      { _tag: 'TextDelta', text: 'No' },
      { _tag: 'ItemClosed', item: { _tag: 'AssistantText', text: 'No', phase: 'FinalAnswer' } },
      { _tag: 'ResponseEnded', outcome: { _tag: 'Refusal' }, usage: { input: 275, output: 71 } },
    ],
  })
})

test('classifies a failed response.done before reading usage', async () => {
  const usage = { input_tokens: -1 }

  const failed = (code: string) =>
    runRequest(() =>
      Effect.succeed(
        sse(
          frame('response.done', {
            response: {
              status: 'failed',
              error: { code, message: 'Private provider details' },
              usage,
            },
          }),
        ),
      ),
    )

  const [usageLimit, serverError, unsafeCode] = await execute(
    Effect.all([failed('usage_limit_reached'), failed('server_error'), failed('server_error\n')]),
  )

  expect(usageLimit).toMatchObject({
    _tag: 'Failure',
    failure: { _tag: 'ProviderError', reason: 'UsageLimitReached' },
  })

  expect(serverError).toMatchObject({
    _tag: 'Failure',
    failure: {
      _tag: 'ProviderError',
      reason: 'StreamFailed',
      message: 'ChatGPT Responses reported a failed response (server_error).',
    },
  })

  expect(unsafeCode).toMatchObject({
    _tag: 'Failure',
    failure: {
      _tag: 'ProviderError',
      reason: 'StreamFailed',
      message: 'ChatGPT Responses reported a failed response.',
    },
  })
})

test('rejects an unfinished turn when replaying the request cannot advance it', async () => {
  const unfinished = frame('response.completed', { response: { end_turn: false } })
  const transient = text('Transient output') + item({ type: 'reasoning', summary: [] })

  const [rejected, saved] = await execute(
    Effect.all([
      runRequest(() => Effect.succeed(sse(transient + unfinished))),
      runRequest(() => Effect.succeed(sse(message('Saved') + unfinished))),
    ]),
  )

  expect(rejected).toMatchObject({
    _tag: 'Failure',
    failure: { _tag: 'ProviderError', reason: 'InvalidResponse' },
  })

  expect(saved).toMatchObject({
    _tag: 'Success',
    success: [{ _tag: 'ItemClosed' }, { _tag: 'ResponseEnded', outcome: { _tag: 'Unfinished' } }],
  })
})

test('reports SignedOut when no ChatGPT credential is stored', async () => {
  const observed = await execute(
    Effect.gen(function* () {
      yield* (yield* CredentialStore).clear

      return yield* collect(yield* ModelProvider, { ...request, account: Option.none() }).pipe(
        Effect.result,
      )
    }).pipe(
      Effect.provide(backendLayer(() => Effect.die('A signed-out request reached the backend.'))),
    ),
  )

  expect(Result.isFailure(observed) ? observed.failure.reason : undefined).toBe('SignedOut')
})

test('stops a bound run whose ChatGPT account is no longer signed in', async () => {
  const calls: Array<string> = []

  const result = await execute(
    Effect.gen(function* () {
      yield* addAccount('acct-other', 0)

      yield* (yield* CredentialStore).delete(ChatGptAccountId.make('acct-fixture'))

      return yield* collect(yield* ModelProvider).pipe(Effect.result)
    }).pipe(
      Effect.provide(
        backendLayer((incoming) =>
          Effect.sync(() => {
            calls.push(incoming.url)

            return new Response(null, { status: 500 })
          }),
        ),
      ),
    ),
  )

  expect(result).toMatchObject({
    _tag: 'Failure',
    failure: { _tag: 'ProviderError', reason: 'AccountChanged' },
  })

  expect(calls).toEqual([])
})

test('sends a bound request with the credential of its own ChatGPT account', async () => {
  const accounts: Array<string | null> = []

  const result = await execute(
    Effect.gen(function* () {
      yield* addAccount('acct-other')

      const provider = yield* ModelProvider

      return {
        listed: yield* provider.accounts?.() ?? Effect.succeed([]),
        events: yield* collect(provider, { ...request, account: Option.some('acct-other') }).pipe(
          Effect.result,
        ),
      }
    }).pipe(
      Effect.provide(
        backendLayer((incoming) =>
          Effect.sync(() => {
            accounts.push(incoming.headers.get('chatgpt-account-id'))

            return sse(terminal)
          }),
        ),
      ),
    ),
  )

  expect(result.listed.map(({ id }) => id)).toEqual(['acct-fixture', 'acct-other'])
  expect(result.events).toMatchObject({ _tag: 'Success', success: [{ _tag: 'ResponseEnded' }] })
  expect(accounts).toEqual(['acct-other'])
})
