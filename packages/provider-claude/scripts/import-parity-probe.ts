import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { ModelProvider } from '@harness/agent-loop/model-provider'
import type { ModelRequest } from '@harness/agent-loop/model-provider'
import type { ModelMessage, ResponseItem } from '@harness/agent-loop/thread-projections'
import { ResponseId, RunId, ThreadId } from '@harness/contracts/ids'
import { Effect, FileSystem, Option, Schema, Stream } from 'effect'

import { makeClaudeLayers } from '../src/provider-claude.ts'
import { streamReply } from './stream-reply.ts'

type Wire = { readonly messages: ReadonlyArray<string>; readonly fixed: string }

type Step = {
  readonly label: string
  readonly input?: string
  readonly restart?: boolean
  readonly call?: string
}

const model = 'claude-opus-5-6'

const steps: ReadonlyArray<Step> = [
  { label: 'first live prompt', input: 'First question.', call: 'toolu_probe_1' },
  { label: 'live tool result' },
  { label: 'live follow-up', input: 'Second question.' },
  { label: 'first import', input: 'Third question.', restart: true, call: 'toolu_probe_2' },
  { label: 'import with a tool result', restart: true },
  { label: 'live after import', input: 'Fourth question.' },
  { label: 'last import', input: 'Fifth question.', restart: true },
]

const JsonObject = Schema.Record(Schema.String, Schema.Json)

const decodeBody = Schema.decodeUnknownSync(
  Schema.Struct({
    messages: Schema.Array(
      Schema.Struct({
        role: Schema.String,
        content: Schema.Union([Schema.String, Schema.Array(JsonObject)]),
      }),
    ),
    system: Schema.Array(JsonObject),
    tools: Schema.Array(JsonObject),
  }),
)

const stable = (value: Schema.Json): Schema.Json => {
  if (Array.isArray(value)) {
    return value.map(stable)
  }

  if (typeof value !== 'object' || value === null) {
    return value
  }

  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== 'cache_control')
      .toSorted(([left], [right]) => (left < right ? -1 : 1))
      .map(([key, child]) => [key, stable(child)]),
  )
}

const wire = (body: Schema.Json): Wire => {
  const { messages, system, tools } = decodeBody(body)

  return {
    fixed: JSON.stringify([system.slice(1), tools].map(stable)),
    messages: messages.map(({ role, content }) =>
      JSON.stringify([
        role,
        typeof content === 'string' ? [{ text: content, type: 'text' }] : stable(content),
      ]),
    ),
  }
}

const reply = (index: number, call: string | undefined) =>
  streamReply(
    [
      {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'thinking', thinking: '', signature: '' },
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'thinking_delta', thinking: `Thought ${index}.` },
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'signature_delta', signature: `signature-${index}` },
      },
      { type: 'content_block_stop', index: 0 },
      {
        type: 'content_block_start',
        index: 1,
        content_block:
          call === undefined
            ? { type: 'text', text: '' }
            : { type: 'tool_use', id: call, name: 'mcp__custom-tools__lookup', input: {} },
      },
      {
        type: 'content_block_delta',
        index: 1,
        delta:
          call === undefined
            ? { type: 'text_delta', text: `Answer ${index}.` }
            : { type: 'input_json_delta', partial_json: '{"key":"probe"}' },
      },
      { type: 'content_block_stop', index: 1 },
      {
        type: 'message_delta',
        delta: { stop_reason: call === undefined ? 'end_turn' : 'tool_use', stop_sequence: null },
        usage: { output_tokens: 1 },
      },
      { type: 'message_stop' },
    ],
    model,
    `msg_probe_${index}`,
  )

const loopback = Effect.acquireRelease(
  Effect.sync(() => {
    const requests: Array<Wire> = []

    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: async (incoming) => {
        if (new URL(incoming.url).pathname !== '/v1/messages') {
          return new Response(null, { status: 404 })
        }

        const index = requests.push(
          wire(Schema.decodeUnknownSync(Schema.Json)(await incoming.json())),
        )

        return reply(index, steps[index - 1]?.call)
      },
    })

    return { origin: server.url.origin, requests, server }
  }),
  ({ server }) => Effect.promise(() => server.stop(true)),
)

const signIn = Effect.fnUntraced(function* (home: string) {
  const fs = yield* FileSystem.FileSystem

  yield* fs.writeFileString(
    join(home, '.claude.json'),
    JSON.stringify({
      oauthAccount: {
        accountUuid: '11111111-1111-4111-8111-111111111111',
        emailAddress: 'probe@example.com',
        organizationUuid: '22222222-2222-4222-8222-222222222222',
      },
    }),
  )

  yield* fs.writeFileString(
    join(home, '.credentials.json'),
    JSON.stringify({
      claudeAiOauth: {
        accessToken: 'sk-ant-oat01-probe-not-a-real-token',
        refreshToken: 'sk-ant-ort01-probe-not-a-real-token',
        expiresAt: Date.now() + 28_800_000,
        scopes: ['user:inference', 'user:profile'],
        subscriptionType: 'max',
      },
    }),
  )
})

const sharedMessages = (previous: Wire, next: Wire) => {
  const different = previous.messages.findIndex(
    (message, index) => next.messages[index] !== message,
  )

  return different === -1 ? previous.messages.length : different
}

const compare = (step: string, previous: Wire | undefined, current: Wire | undefined) => {
  if (!previous || !current) {
    return { step, repeatsPrefix: false }
  }

  const shared = sharedMessages(previous, current)
  const sameSystemAndTools = previous.fixed === current.fixed

  return sameSystemAndTools && shared === previous.messages.length
    ? { step, repeatsPrefix: true }
    : {
        step,
        repeatsPrefix: false,
        sameSystemAndTools,
        sharedMessages: shared,
        previousMessages: previous.messages.length,
      }
}

const probeResult = (item: ResponseItem): ReadonlyArray<ModelMessage> =>
  item._tag === 'ToolCall'
    ? [
        {
          _tag: 'ToolResult',
          toolCallId: item.toolCallId,
          outcome: { _tag: 'Completed', content: 'probe value' },
        },
      ]
    : []

const makeRequest = (
  index: number,
  account: ModelRequest['account'],
  messages: ReadonlyArray<ModelMessage>,
): ModelRequest => ({
  threadId: ThreadId.make('import-parity-probe'),
  runId: RunId.make('import-parity-probe'),
  responseId: ResponseId.make(`response-${index}`),
  account,
  systemPrompt: 'Answer in one word.',
  model,
  thinking: 'medium',
  speed: 'standard',
  tools: [
    {
      name: 'lookup',
      description: 'Look up a key.',
      inputSchema: { type: 'object', properties: { key: { type: 'string' } } },
    },
  ],
  messages,
})

const converse = Effect.fnUntraced(function* (requests: ReadonlyArray<Wire>) {
  const provider = yield* ModelProvider
  const accounts = yield* provider.accounts?.(model) ?? Effect.succeed([])
  const account = Option.fromUndefinedOr(accounts[0]?.id)

  const messages: Array<ModelMessage> = []

  for (const [index, { label, input, restart }] of steps.entries()) {
    if (input !== undefined) {
      messages.push({ _tag: 'UserMessage', attachments: [], mentions: [], text: input })
    }

    const request = makeRequest(index, account, messages.slice())

    if (restart) {
      yield* provider.releaseSession?.(request) ?? Effect.void
    }

    const events = yield* Stream.runCollect(provider.stream(request))

    if (requests.length !== index + 1) {
      return yield* Effect.fail(
        `${label} ended after ${requests.length} model requests instead of ${index + 1}.`,
      )
    }

    const items = events.flatMap((event) => (event._tag === 'ItemClosed' ? [event.item] : []))

    messages.push(
      { _tag: 'ModelResponse', responseId: request.responseId, items },
      ...items.flatMap(probeResult),
    )
  }
})

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const home = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-claude-probe-' })
  const { origin, requests } = yield* loopback

  yield* signIn(home)

  const layers = yield* makeClaudeLayers({
    command: 'env',
    args: [`ANTHROPIC_BASE_URL=${origin}`, '_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL=1', 'claude'],
    cwd: home,
    accountsDirectory: join(home, 'accounts'),
    env: {
      HOME: home,
      CLAUDE_CONFIG_DIR: home,
      HTTP_PROXY: origin,
      HTTPS_PROXY: origin,
      http_proxy: origin,
      https_proxy: origin,
      NO_PROXY: '127.0.0.1',
      no_proxy: '127.0.0.1',
    },
  })

  yield* converse(requests).pipe(Effect.provide(layers()))

  return steps
    .slice(1)
    .map(({ label }, index) => compare(label, requests[index], requests[index + 1]))
}).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.timeout('2 minutes'))

const reports = await Effect.runPromise(program)

for (const report of reports) {
  await Bun.write(Bun.stdout, `${JSON.stringify(report)}\n`)
}

if (reports.some(({ repeatsPrefix }) => !repeatsPrefix)) {
  process.exitCode = 1
}
