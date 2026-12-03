import { expect, test } from 'bun:test'

import { ModelProvider } from '@harness/agent-loop/model-provider'
import type { ModelRequest } from '@harness/agent-loop/model-provider'
import { ResponseId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Deferred, Effect, Fiber, Stream } from 'effect'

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
  terminal,
  text,
} from './provider-codex.fixture.ts'
import type { Endpoint } from './provider-codex.fixture.ts'

const collect = (provider: typeof ModelProvider.Service, input = request) =>
  Stream.runCollect(provider.stream(input))

const invoke = (respond: Endpoint, input = request) =>
  execute(
    Effect.gen(function* () {
      return yield* collect(yield* ModelProvider, input).pipe(Effect.result)
    }).pipe(Effect.provide(backendLayer(respond))),
  )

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
    text('Café'),
    message('Café'),
    item({
      type: 'reasoning',
      summary: [{ type: 'summary_text', text: 'Check both values.' }],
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
      { _tag: 'TextDelta', text: 'Café' },
      { _tag: 'ItemClosed', item: { _tag: 'AssistantText', text: 'Café' } },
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
        stopReason: 'ToolUse',
        unfinished: false,
        usage: { input: 275, output: 71, cacheRead: 210, cacheWrite: 15 },
      },
    ],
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
      stream: true,
      store: false,
      instructions: 'Test prompt',
      include: ['reasoning.encrypted_content'],
      reasoning: { effort: 'xhigh', summary: 'auto' },
      input: [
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
      tools: [
        {
          type: 'function',
          name: 'lookup',
          description: 'Look up a value.',
          parameters: { type: 'object' },
          strict: false,
        },
      ],
    },
  })

  expect(JSON.stringify(sent[0]?.body)).not.toMatch(/encrypted-other|signature-claude/)

  const session = sent[0]?.session

  expect(session).toMatch(/^[a-f0-9]{64}$/)
  expect(sent[0]?.body).toMatchObject({ prompt_cache_key: session })
  expect(sent[1]).toEqual(sent[0])
  expect(sent[2]?.session).not.toBe(session)
})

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

test('does not refresh or replay a second HTTP 401', async () => {
  const { respond, requests, grants } = refreshScenario(new Response(null, { status: 401 }))

  expect(await invoke(respond)).toMatchObject({
    _tag: 'Failure',
    failure: { _tag: 'ProviderError', reason: 'ProviderUnavailable' },
  })

  expect(grants).toEqual(['initial-refresh'])
  expect(requests).toHaveLength(2)
})

test('does not replay a request under a different ChatGPT account', async () => {
  const { respond, requests } = refreshScenario(sse(terminal), accessToken('acct-other'))

  expect(await invoke(respond)).toMatchObject({
    _tag: 'Failure',
    failure: { _tag: 'ProviderError', reason: 'ProviderUnavailable' },
  })

  expect(requests).toHaveLength(1)
})

test('reports HTTP 429 as rate limited without retrying', async () => {
  const requests: Array<string> = []

  const result = await invoke((incoming) =>
    Effect.sync(() => {
      requests.push(incoming.url)

      return Response.json({ error: { type: 'usage_limit_reached' } }, { status: 429 })
    }),
  )

  expect(result).toMatchObject({
    _tag: 'Failure',
    failure: {
      _tag: 'ProviderError',
      reason: 'RateLimited',
      message: expect.stringContaining('usage_limit_reached'),
    },
  })

  expect(requests).toEqual(['https://chatgpt.com/backend-api/codex/responses'])
})

test('reports a plan limit sent in the event stream as rate limited', async () => {
  const result = await invoke(() =>
    Effect.succeed(
      sse(
        frame('response.failed', {
          response: { error: { code: 'usage_not_included' } },
        }),
      ),
    ),
  )

  expect(result).toMatchObject({
    _tag: 'Failure',
    failure: { _tag: 'ProviderError', reason: 'RateLimited' },
  })
})

test('keeps closed items and fails on malformed SSE without waiting for the connection to end', async () => {
  const closed: Array<unknown> = []

  const layer = backendLayer(() =>
    Effect.succeed(
      sse(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(`${message('Keep me')}data: {bad json}\r\n\r\n`))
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

test('does not commit an incomplete tool call on an output limit', async () => {
  const result = await invoke(() =>
    Effect.succeed(
      sse(
        [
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
    success: [{ _tag: 'ResponseEnded', stopReason: 'Length', unfinished: false }],
  })
})
