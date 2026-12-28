import { ModelProvider } from '@harness/agent-loop/model-provider'
import type { ModelRequest } from '@harness/agent-loop/model-provider'
import type { ModelMessage } from '@harness/agent-loop/thread-projections'
import { ResponseId, RunId, ThreadId } from '@harness/contracts/ids'
import { Effect, Layer, Option, Redacted, Schema } from 'effect'
import { FetchHttpClient } from 'effect/http'

import { ChatGptAuth } from '../src/chatgpt-auth.ts'
import { CredentialLock } from '../src/credential-lock.ts'
import { CredentialStore } from '../src/credential-store.ts'
import { codexLayer, codexLayerBun } from '../src/provider-codex.ts'
import { collect, inputTokens, report, user } from './probe-responses.ts'

const [mode = 'loopback', model = 'gpt-6-luna'] = process.argv.slice(2)

const inventory = Array.from(
  { length: 800 },
  (_, index) => `Shelf ${index}: item ${17 * index + 11}, quantity ${29 * index + 5}.`,
).join('\n')

const converse = Effect.gen(function* () {
  const provider = yield* ModelProvider
  const parent = ThreadId.make(crypto.randomUUID())
  const systemPrompt = `Synthetic inventory ${crypto.randomUUID()}\n${inventory}\nAnswer in one word.`

  const send = Effect.fnUntraced(function* (
    label: string,
    messages: ReadonlyArray<ModelMessage>,
    account: ModelRequest['account'],
    scope: Pick<ModelRequest, 'threadId' | 'cacheThread'>,
  ) {
    const responseId = ResponseId.make(crypto.randomUUID())

    const response = yield* collect(provider, {
      ...scope,
      runId: RunId.make('side-chat-cache-probe'),
      responseId,
      account,
      systemPrompt,
      model,
      thinking: 'low',
      speed: 'standard',
      tools: [],
      messages,
    })

    return {
      label,
      cachedInputTokens: response.end.usage.cacheRead,
      totalInputTokens: inputTokens(response.end),
      account: Option.orElse(account, () => response.account),
      messages: [
        ...messages,
        { _tag: 'ModelResponse', responseId, items: response.items } as const,
      ],
    }
  })

  const first = yield* send('parent first request', [user('Say ready.')], Option.none(), {
    threadId: parent,
  })

  const followUp = yield* send(
    'parent follow-up',
    [...first.messages, user('Say steady.')],
    first.account,
    { threadId: parent },
  )

  const inherited: ReadonlyArray<ModelMessage> = [
    ...followUp.messages,
    {
      _tag: 'RunNote',
      text: 'You are in a side chat. The conversation above belongs to its parent.',
    },
  ]

  const shared = yield* send(
    'side chat with the shared scope',
    [...inherited, user('Say go.')],
    first.account,
    { threadId: ThreadId.make(crypto.randomUUID()), cacheThread: parent },
  )

  const separate = yield* send(
    'side chat with its own scope',
    [...inherited, user('Say stop.')],
    first.account,
    { threadId: ThreadId.make(crypto.randomUUID()) },
  )

  return [first, followUp, shared, separate].map(
    ({ label, cachedInputTokens, totalInputTokens }) => ({
      label,
      cachedInputTokens,
      totalInputTokens,
    }),
  )
})

const decodeBody = Schema.decodeUnknownSync(
  Schema.Struct({
    prompt_cache_key: Schema.String,
    input: Schema.Array(Schema.Json),
    tools: Schema.Array(Schema.Json),
  }),
)

const loopback = Effect.acquireRelease(
  Effect.sync(() => {
    const requests: Array<ReturnType<typeof decodeBody>> = []

    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: async (incoming) => {
        const index = requests.push(decodeBody(await incoming.json()))

        const events = [
          {
            type: 'response.output_item.done',
            item: { type: 'message', content: [{ type: 'output_text', text: `Answer ${index}.` }] },
          },
          {
            type: 'response.completed',
            response: { status: 'completed', usage: { input_tokens: 1, output_tokens: 1 } },
          },
        ]

        return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
          headers: { 'content-type': 'text/event-stream' },
        })
      },
    })

    return { origin: server.url.origin, requests, server }
  }),
  ({ server }) => Effect.promise(() => server.stop(true)),
)

const probeCredential = Redacted.make(
  JSON.stringify({
    _tag: 'ChatGptCredential',
    accountId: 'probe-account',
    accessToken: 'probe-not-a-real-token',
    refreshToken: 'probe-not-a-real-token',
    expiresAt: Date.now() + 3_600_000,
  }),
)

const checkPrefix = Effect.gen(function* () {
  const { origin, requests } = yield* loopback

  const redirect = (_input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
    fetch(origin, init)

  const auth = ChatGptAuth.layer.pipe(
    Layer.provide([CredentialStore.layerMemory(probeCredential), CredentialLock.layerMemory]),
  )

  yield* converse.pipe(
    Effect.provide(codexLayer.pipe(Layer.provide(auth), Layer.provide(FetchHttpClient.layer))),
    Effect.provideService(
      FetchHttpClient.Fetch,
      Object.assign(redirect, { preconnect: fetch.preconnect }),
    ),
  )

  const [, followUp, shared, separate] = requests

  if (!followUp || !shared || !separate || requests.length !== 4) {
    return yield* Effect.fail(`The loopback server got ${requests.length} requests instead of 4.`)
  }

  const repeatsPrefix =
    JSON.stringify([shared.tools, shared.input.slice(0, followUp.input.length)]) ===
    JSON.stringify([followUp.tools, followUp.input])

  const sharesKey = shared.prompt_cache_key === followUp.prompt_cache_key
  const ownKey = separate.prompt_cache_key !== followUp.prompt_cache_key

  report('prefix', { model, parentItems: followUp.input.length, repeatsPrefix, sharesKey, ownKey })

  if (!repeatsPrefix || !sharesKey || !ownKey) {
    return yield* Effect.fail('The side chat does not repeat the prefix and key of its parent.')
  }
})

const measure = Effect.gen(function* () {
  for (const row of yield* converse.pipe(Effect.provide(codexLayerBun))) {
    report('cache', { model, ...row })
  }
})

const outcome = await Effect.runPromise(
  checkPrefix.pipe(
    Effect.andThen(mode === 'live' ? measure : Effect.void),
    Effect.scoped,
    Effect.timeout('3 minutes'),
    Effect.result,
  ),
)

if (outcome._tag === 'Failure') {
  const { failure } = outcome

  process.stderr.write(
    `${typeof failure === 'string' ? failure : 'reason' in failure ? String(failure.reason) : failure._tag}\n`,
  )

  process.exitCode = 1
}
