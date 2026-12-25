import { Effect, Layer, Redacted } from 'effect'
import { Base64Url } from 'effect/encoding'
import type { HttpClientRequest } from 'effect/http'
import { HttpClient, HttpClientResponse } from 'effect/http'
import { TestClock } from 'effect/testing'

import { ChatGptAuth } from './chatgpt-auth.ts'
import { CredentialLock } from './credential-lock.ts'
import { ChatGptAccountId, CredentialStore } from './credential-store.ts'

export const jwt = (account: string, issue = 'fixture') => {
  const payload = Base64Url.encode(
    JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: account }, issue }),
  )

  return `eyJhbGciOiJSUzI1NiJ9.${payload}.test-signature`
}

export const accountId = ChatGptAccountId.make('acct-test')
export const otherAccountId = ChatGptAccountId.make('acct-other')
export const accessToken = jwt(accountId, 'renewed')
export const oldAccess = jwt(accountId, 'saved')
export const otherAccess = jwt(otherAccountId, 'other')
export const oldRefresh = 'old-refresh-fixture'
export const nextRefresh = 'rotated-refresh-fixture'

export const entry = Redacted.make(
  JSON.stringify({
    _tag: 'ChatGptCredential',
    accessToken: oldAccess,
    refreshToken: oldRefresh,
    accountId,
    expiresAt: 120_000,
  }),
)

export const tokenResponse = () =>
  Response.json({ access_token: accessToken, refresh_token: nextRefresh, expires_in: 600 })

export const unexpected = () => Effect.die(new Error('Unexpected OAuth request'))

type OAuthEndpoint = (request: HttpClientRequest.HttpClientRequest) => Effect.Effect<Response>

export const authLayer = (
  respond: OAuthEndpoint,
  store = CredentialStore.layerMemory(),
  callbackPort = 0,
  lock = CredentialLock.layerMemory,
) =>
  ChatGptAuth.layerWithCallbackPort(callbackPort).pipe(
    Layer.provideMerge(store),
    Layer.provide(lock),
    Layer.provide(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          respond(request).pipe(
            Effect.map((response) => HttpClientResponse.fromWeb(request, response)),
          ),
        ),
      ),
    ),
  )

export const run = <A, E>(scenario: Effect.Effect<A, E>) =>
  Effect.runPromise(scenario.pipe(Effect.provide(TestClock.layer()), Effect.timeout('30 seconds')))

export const bodyText = ({ body }: HttpClientRequest.HttpClientRequest) => {
  if (body._tag !== 'Uint8Array') {
    throw new Error(`Expected a buffered request body, got ${body._tag}`)
  }

  return new TextDecoder().decode(body.body)
}

export const form = (request: HttpClientRequest.HttpClientRequest) =>
  Object.fromEntries(new URLSearchParams(bodyText(request)))
