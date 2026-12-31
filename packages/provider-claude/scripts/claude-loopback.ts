import { join } from 'node:path'

import { Effect, FileSystem, Schema } from 'effect'

import { makeClaudeLayers } from '../src/provider-claude.ts'

export type Wire = { readonly messages: ReadonlyArray<string>; readonly fixed: string }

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

const loopback = (reply: (index: number) => Response) =>
  Effect.acquireRelease(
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

          return reply(index)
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

export const sharedMessages = (previous: Wire, next: Wire) => {
  const different = previous.messages.findIndex(
    (message, index) => next.messages[index] !== message,
  )

  return different === -1 ? previous.messages.length : different
}

export const loopbackEnvironment = (home: string, origin: string) => ({
  HOME: home,
  CLAUDE_CONFIG_DIR: home,
  HTTP_PROXY: origin,
  HTTPS_PROXY: origin,
  http_proxy: origin,
  https_proxy: origin,
  NO_PROXY: '127.0.0.1',
  no_proxy: '127.0.0.1',
})

export const loopbackClaude = Effect.fnUntraced(function* (reply: (index: number) => Response) {
  const fs = yield* FileSystem.FileSystem
  const home = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-claude-probe-' })
  const { origin, requests } = yield* loopback(reply)

  yield* signIn(home)

  const layers = yield* makeClaudeLayers({
    command: 'env',
    args: [`ANTHROPIC_BASE_URL=${origin}`, '_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL=1', 'claude'],
    cwd: home,
    accountsDirectory: join(home, 'accounts'),
    env: loopbackEnvironment(home, origin),
  })

  return { requests, layer: layers() }
})
