import type { ModelRequest } from '@harness/agent-loop/model-provider'
import { ResponseId, RunId, ThreadId } from '@harness/contracts/ids'
import { DateTime, Effect, Layer, Option, Redacted, Schema } from 'effect'
import { Base64Url } from 'effect/encoding'
import { HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http'
import { TestClock } from 'effect/testing'

import { ChatGptAuth } from './chatgpt-auth.ts'
import { CredentialLock } from './credential-lock.ts'
import { ChatGptAccountId, ChatGptCredential, CredentialStore } from './credential-store.ts'
import { codexLayer } from './provider-codex.ts'

export const request: ModelRequest = {
  threadId: ThreadId.make('test-thread'),
  responseId: ResponseId.make('test-response'),
  runId: RunId.make('test-run'),
  account: Option.some('acct-fixture'),
  model: 'gpt-6-luna',
  thinking: 'off',
  speed: 'standard',
  systemPrompt: 'Test prompt',
  messages: [{ _tag: 'UserMessage', attachments: [], mentions: [], text: 'Look up a value.' }],
  tools: [{ name: 'lookup', description: 'Look up a value.', inputSchema: { type: 'object' } }],
}

const fixtureAccount = ChatGptAccountId.make('acct-fixture')

const credential = Redacted.make(
  JSON.stringify({
    _tag: 'ChatGptCredential',
    accountId: 'acct-fixture',
    accessToken: 'valid-by-expiry',
    refreshToken: 'initial-refresh',
    expiresAt: 3_600_000,
  }),
)

export const accessToken = (accountId: string) =>
  `header.${Base64Url.encode(
    JSON.stringify({
      'https://api.openai.com/auth': { chatgpt_account_id: accountId },
    }),
  )}.signature`

export const addAccount = Effect.fnUntraced(function* (accountId: string, expiresAt = 3_600_000) {
  const store = yield* CredentialStore

  yield* store.set(
    ChatGptCredential.make({
      accountId: ChatGptAccountId.make(accountId),
      accessToken: Redacted.make(accessToken(accountId)),
      refreshToken: Redacted.make(`${accountId}-refresh`),
      expiresAt: DateTime.toUtc(DateTime.makeUnsafe(expiresAt)),
    }),
  )
})

export const replaceAccount = (accountId: string) =>
  addAccount(accountId).pipe(
    Effect.andThen(Effect.flatMap(CredentialStore, (store) => store.delete(fixtureAccount))),
  )

export const storedSignInLayer = ChatGptAuth.layer.pipe(
  Layer.provideMerge(CredentialStore.layerMemory(credential)),
  Layer.provide(CredentialLock.layerMemory),
)

export type Endpoint = (request: Request) => Effect.Effect<Response>

export const backendLayer = (respond: Endpoint) => {
  const backend = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((input, _url, signal) =>
      HttpClientRequest.toWeb(input, { signal }).pipe(
        Effect.orDie,
        Effect.flatMap(respond),
        Effect.map((response) => HttpClientResponse.fromWeb(input, response)),
      ),
    ),
  )

  return codexLayer.pipe(Layer.provideMerge(storedSignInLayer), Layer.provide(backend))
}

export const execute = <A, E>(program: Effect.Effect<A, E>) =>
  Effect.runPromise(program.pipe(Effect.provide(TestClock.layer()), Effect.timeout('30 seconds')))

export const frame = (type: string, fields: Readonly<Record<string, Schema.Json>>) =>
  `data: ${JSON.stringify({ type, ...fields })}\r\n\r\n`

export const text = (value: string) => frame('response.output_text.delta', { delta: value })

export const item = (value: Schema.Json) => frame('response.output_item.done', { item: value })

export const message = (value: string) =>
  item({ type: 'message', content: [{ type: 'output_text', text: value }] })

export const call = (id: string, args: string) =>
  item({ type: 'function_call', call_id: id, name: 'lookup', arguments: args, status: 'completed' })

export const terminal = frame('response.completed', {
  response: {
    status: 'completed',
    usage: {
      input_tokens: 500,
      output_tokens: 71,
      input_tokens_details: { cached_tokens: 210, cache_write_tokens: 15 },
    },
  },
})

export const sse = (body: string | ReadableStream<Uint8Array>) =>
  new Response(body, { headers: { 'content-type': 'text/event-stream' } })

export const requestJson = (input: Request) =>
  Effect.promise(() => input.text()).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))),
    Effect.orDie,
  )
