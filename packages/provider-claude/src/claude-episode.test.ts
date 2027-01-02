import { beforeAll, expect, test } from 'bun:test'

import type { ProviderError, ProviderEvent } from '@harness/agent-loop/model-provider'
import { Effect, Fiber, Queue, Stream } from 'effect'
import type { Schema } from 'effect'
import { TestClock } from 'effect/testing'

import { importHistory, streamEpisode } from './claude-episode.ts'
import type { ClaudeProcess } from './claude-process.ts'
import { decodeLine } from './cli-protocol.ts'
import type { CliMessage } from './cli-protocol.ts'
import { assistant, idleProcess, request, user } from './provider-claude.fixture.ts'
import { makeExchange } from './tool-exchange.ts'

let failure: ProviderError

beforeAll(async () => {
  failure = await Effect.runPromise(
    Effect.gen(function* () {
      const lines = yield* Queue.unbounded<CliMessage>()
      const pulls = yield* Queue.unbounded<void>()

      const child: ClaudeProcess = {
        ...idleProcess,
        read: Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(lines))),
      }

      const response = yield* streamEpisode(
        child,
        makeExchange(child, new Map()),
        { startedAt: 0n },
        Effect.void,
        () => Effect.void,
      ).pipe(Stream.runDrain, Effect.flip, Effect.forkChild)

      yield* Queue.take(pulls)

      for (const at of ['3 minutes', '3 minutes', '3 minutes'] as const) {
        yield* TestClock.adjust(at)

        yield* Queue.offer(lines, { type: 'other' })

        yield* Queue.take(pulls)
      }

      yield* TestClock.adjust('4 minutes')

      return yield* Fiber.join(response)
    }).pipe(Effect.provide(TestClock.layer())),
  )
})

test('keeps reading past four minutes of activity and fails after four minutes of silence', () => {
  expect(failure.reason).toBe('InactivityTimeout')
})

test('starts timing after history confirmation but before the live user write returns', async () => {
  const first = request([user('original')])

  const history = request([
    ...first.messages,
    assistant(first, [{ _tag: 'AssistantText', text: 'answer' }]),
    user('live'),
  ])

  const child: ClaudeProcess = {
    ...idleProcess,
    read: TestClock.adjust('100 millis').pipe(
      Effect.andThen(decodeLine('{"type":"result","subtype":"success"}', 100_000_000n)),
    ),
    write: (line) => (line.includes('"text":"live"') ? TestClock.adjust('20 millis') : Effect.void),
  }

  const aliases = new Map()

  const dispatch = await Effect.runPromise(
    importHistory(
      child,
      makeExchange(child, aliases),
      history,
      aliases,
      '1h',
      Effect.void,
      () => '',
    ).pipe(Effect.provide(TestClock.layer())),
  )

  expect(dispatch).toEqual({ _tag: 'Imported', startedAt: 100_000_000n })
})

const failedEpisode = (
  fields: Record<string, string | number | null>,
  sent?: Parameters<typeof streamEpisode>[5],
) => {
  const child: ClaudeProcess = {
    ...idleProcess,
    read: decodeLine(
      JSON.stringify({ type: 'result', subtype: 'success', is_error: true, ...fields }),
      0n,
    ),
  }

  return Effect.runPromise(
    streamEpisode(
      child,
      makeExchange(child, new Map()),
      { startedAt: 0n },
      Effect.void,
      () => Effect.void,
      sent,
    ).pipe(Stream.runDrain, Effect.flip),
  )
}

const failedResults = [
  [
    'subscription usage limit',
    {
      terminal_reason: 'api_error',
      api_error_status: 429,
      api_error_type: 'rate_limit_error',
      api_error: 'usage_limit_reached',
    },
    'UsageLimitReached',
  ],
  ['HTTP 429 without a reason field', { api_error_status: 429 }, 'RateLimited'],
  ['HTTP 408 request timeout', { api_error_status: 408 }, 'TransportFailed'],
  ['HTTP 409 lock timeout', { api_error_status: 409 }, 'ProviderFailed'],
  [
    'overloaded',
    { terminal_reason: 'api_error', api_error_status: 529, api_error_type: 'overloaded_error' },
    'ProviderFailed',
  ],
  [
    'authentication failure',
    { terminal_reason: 'api_error', api_error_status: 401, api_error_type: 'authentication_error' },
    'ProviderUnavailable',
  ],
  [
    'internal server error',
    { terminal_reason: 'api_error', api_error_status: 500, api_error_type: 'api_error' },
    'ProviderFailed',
  ],
  [
    'permission failure',
    { terminal_reason: 'api_error', api_error_status: 403, api_error_type: 'permission_error' },
    'ProviderUnavailable',
  ],
  [
    'unknown model',
    { terminal_reason: 'api_error', api_error_status: 404, api_error_type: 'not_found_error' },
    'ProviderUnavailable',
  ],
  [
    'invalid request',
    {
      terminal_reason: 'api_error',
      api_error_status: 400,
      api_error_type: 'invalid_request_error',
    },
    'InvalidRequest',
  ],
  [
    'HTTP 400 with only overflow text',
    { api_error_status: 400, result: 'Prompt is too long' },
    'ContextOverflow',
  ],
  [
    'prompt too long',
    {
      terminal_reason: 'prompt_too_long',
      api_error_status: 400,
      api_error_type: 'invalid_request_error',
    },
    'ContextOverflow',
  ],
  [
    'request too large',
    { terminal_reason: 'image_error', api_error_status: 413, api_error_type: 'request_too_large' },
    'ImageRejected',
  ],
  [
    'dead proxy',
    { terminal_reason: 'api_error', api_error_status: null, api_error: 'connection_failed' },
    'TransportFailed',
  ],
  ['older CLI without reason fields', {}, 'StreamFailed'],
] satisfies Array<[string, Record<string, string | number | null>, ProviderError['reason']]>

test.each(failedResults)('classifies a failed CLI result for %s', async (_name, fields, reason) => {
  expect((await failedEpisode(fields)).reason).toBe(reason)
})

test('reports a refused request with a PDF as a rejected attachment, and no other failure', async () => {
  const sent = { images: true, documents: true }

  const reason = async (fields: Record<string, string | number | null>) =>
    (await failedEpisode(fields, sent)).reason

  expect(await reason({ api_error_status: 400, result: 'The PDF is not valid.' })).toBe(
    'ImageRejected',
  )

  expect(await reason({ result: 'Could not process PDF' })).toBe('ImageRejected')

  expect(await reason({ api_error_status: 400, result: 'Prompt is too long' })).toBe(
    'ContextOverflow',
  )

  expect(await reason({ api_error_status: 401 })).toBe('ProviderUnavailable')

  expect(await reason({ api_error_status: 529 })).toBe('ProviderFailed')
})

test('shows the usage limit reset time without subsequent CLI result lines', async () => {
  const reset = "You've hit your 5-hour limit · resets 7:14pm (America/Sao_Paulo)"

  const error = await failedEpisode({
    api_error: 'usage_limit_reached',
    result: `${reset}\nMore details on another line.`,
  })

  expect(error.message).toEndWith(reset)
})

test('makes bidirectional controls visible in CLI failure details', async () => {
  const error = await failedEpisode({ result: 'Try again after \u202e7:14pm\u202c.' })

  expect(error.message).toEndWith(String.raw`Try again after \u202e7:14pm\u202c.`)
})

const replay = async (frames: ReadonlyArray<Schema.Json>) => {
  const lines = frames.map((frame, index) =>
    decodeLine(JSON.stringify(frame), BigInt(110 + index * 10) * 1_000_000n),
  )

  const events: Array<ProviderEvent> = []

  const child: ClaudeProcess = {
    ...idleProcess,
    read: Effect.suspend(() => lines.shift() ?? Effect.never),
  }

  const result = await Effect.runPromise(
    streamEpisode(
      child,
      makeExchange(child, new Map()),
      { startedAt: 100_000_000n },
      Effect.void,
      () => Effect.void,
    ).pipe(
      Stream.runForEach((event) => Effect.sync(() => events.push(event))),
      Effect.result,
    ),
  )

  return { events, result }
}

const api = (event: Schema.Json) => ({ type: 'stream_event', event })

test('times thinking from the first nonempty delta through message stop, not the later CLI result', async () => {
  const { events } = await replay([
    { type: 'rate_limit_event' },
    api({ type: 'message_start' }),
    api({ type: 'content_block_start', index: 0, content_block: { type: 'thinking' } }),
    api({ type: 'content_block_delta', index: 0, delta: { thinking: '' } }),
    api({ type: 'content_block_delta', index: 0, delta: { thinking: 'plan' } }),
    api({ type: 'content_block_delta', index: 0, delta: { signature: 'signed' } }),
    api({ type: 'content_block_stop', index: 0 }),
    api({ type: 'message_delta', delta: { stop_reason: 'end_turn' } }),
    api({ type: 'message_stop' }),
    { type: 'result', subtype: 'success' },
  ])

  expect(events.at(-1)).toMatchObject({
    _tag: 'ResponseEnded',
    timing: { timeToFirstTokenMs: 50, generationMs: 40 },
  })
})

const cutStop = {
  type: 'stream_event',
  event: { type: 'message_stop' },
  abandoned_blocks: { api_message_id: 'msg_cut', from_block_index: 1 },
}

const continuation = [
  {
    type: 'user',
    message: {
      role: 'user',
      content: [{ type: 'text', text: 'Your response above was cut off.' }],
    },
    isSynthetic: true,
  },
  api({ type: 'message_start', message: { model: 'claude-haiku-4-5-20251001' } }),
  api({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
  api({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Again' } }),
  api({ type: 'content_block_stop', index: 0 }),
  api({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4 } }),
  api({ type: 'message_stop' }),
  { type: 'result', subtype: 'success', is_error: false, result: 'Again' },
]

const textCut = [
  api({ type: 'message_start', message: { model: 'claude-haiku-4-5-20251001' } }),
  api({
    type: 'content_block_start',
    index: 0,
    content_block: { type: 'thinking', thinking: '', signature: '' },
  }),
  api({
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'thinking_delta', thinking: 'plan' },
  }),
  api({
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'signature_delta', signature: 'signed' },
  }),
  api({ type: 'content_block_stop', index: 0 }),
  api({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }),
  api({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Durable wr' } }),
  api({ type: 'content_block_stop', index: 1 }),
  cutStop,
  ...continuation,
]

const toolCut = [
  api({ type: 'message_start', message: { model: 'claude-haiku-4-5-20251001' } }),
  api({
    type: 'content_block_start',
    index: 0,
    content_block: { type: 'tool_use', id: 'toolu_cut', name: 'sample', input: {} },
  }),
  api({
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'input_json_delta', partial_json: '{"index":' },
  }),
  api({ type: 'content_block_stop', index: 0 }),
  { ...cutStop, abandoned_blocks: { api_message_id: 'msg_cut', from_block_index: 0 } },
  ...continuation,
]

test('fails a cut response as a transport failure and keeps its cut text block open', async () => {
  const { events, result } = await replay(textCut)

  expect(result).toMatchObject({ _tag: 'Failure', failure: { reason: 'TransportFailed' } })

  expect(events).toEqual([
    {
      _tag: 'ItemClosed',
      item: {
        _tag: 'Reasoning',
        text: 'plan',
        signature: { model: 'claude-haiku-4-5-20251001', value: 'signed' },
      },
      itemIndex: 0,
    },
    { _tag: 'TextDelta', text: 'Durable wr', itemIndex: 1 },
  ])
})

test('fails a response cut inside tool arguments as a transport failure', async () => {
  const { events, result } = await replay(toolCut)

  expect(result).toMatchObject({ _tag: 'Failure', failure: { reason: 'TransportFailed' } })
  expect(events).toEqual([])
})

const interleavedCut = [
  api({ type: 'message_start', message: { model: 'claude-haiku-4-5-20251001' } }),
  api({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
  api({
    type: 'content_block_start',
    index: 1,
    content_block: { type: 'tool_use', id: 'toolu_late', name: 'sample', input: {} },
  }),
  api({
    type: 'content_block_delta',
    index: 1,
    delta: { type: 'input_json_delta', partial_json: '{"index":1}' },
  }),
  api({ type: 'content_block_stop', index: 1 }),
  api({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Still' } }),
  api({ type: 'content_block_stop', index: 0 }),
  api({ type: 'message_delta', delta: {}, usage: { output_tokens: 4 } }),
  cutStop,
  ...continuation,
]

test('keeps a closed tool block unconfirmed until a later block or the stop reason', async () => {
  const { events, result } = await replay(interleavedCut)

  expect(result).toMatchObject({ _tag: 'Failure', failure: { reason: 'TransportFailed' } })
  expect(events).toEqual([{ _tag: 'TextDelta', text: 'Still', itemIndex: 0 }])
})

const claimedToolCut = [
  api({ type: 'message_start', message: { model: 'claude-haiku-4-5-20251001' } }),
  api({
    type: 'content_block_start',
    index: 0,
    content_block: { type: 'tool_use', id: 'toolu_claimed', name: 'mcp__custom-tools__sample' },
  }),
  api({
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'input_json_delta', partial_json: '{"index":0}' },
  }),
  api({ type: 'content_block_stop', index: 0 }),
  {
    type: 'control_request',
    request_id: 'mcp-10',
    request: {
      subtype: 'mcp_message',
      server_name: 'custom-tools',
      message: {
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: {
          name: 'sample',
          arguments: { index: 0 },
          _meta: { 'claudecode/toolUseId': 'toolu_claimed' },
        },
      },
    },
  },
  cutStop,
  ...continuation,
]

test('fails a response cut after its claimed final tool block without closing the call', async () => {
  const { events, result } = await replay(claimedToolCut)

  expect(result).toMatchObject({ _tag: 'Failure', failure: { reason: 'TransportFailed' } })
  expect(events).toEqual([])
})

const answeredBeforeStop = (block: Schema.Json, deltas: ReadonlyArray<Schema.Json>) => [
  api({ type: 'message_start', message: { model: 'claude-haiku-4-5-20251001' } }),
  api({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'Done' } }),
  api({ type: 'content_block_stop', index: 0 }),
  api({ type: 'content_block_start', index: 1, content_block: block }),
  ...deltas.map((delta) => api({ type: 'content_block_delta', index: 1, delta })),
  api({ type: 'content_block_stop', index: 1 }),
  { type: 'result', subtype: 'success', is_error: false, result: 'Done' },
]

test.each([
  ['an unconfirmed final block', { type: 'text', text: ' and more' }, []],
  [
    'a malformed final tool block',
    { type: 'tool_use', id: 'toolu_bad', name: 'sample', input: {} },
    [{ type: 'input_json_delta', partial_json: '{"index":' }],
  ],
] satisfies Array<[string, Schema.Json, ReadonlyArray<Schema.Json>]>)(
  'rejects a successful result that arrives after %s',
  async (_name, block, deltas) => {
    const { events, result } = await replay(answeredBeforeStop(block, deltas))

    expect(result).toMatchObject({ _tag: 'Failure', failure: { reason: 'InvalidResponse' } })
    expect(events.some((event) => event._tag === 'ResponseEnded')).toBe(false)
  },
)
