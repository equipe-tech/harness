import { Clock, Data, DateTime, Duration, Effect, Option, Redacted, Schema } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http'

import { SignInFailed } from './chatgpt-auth-error.ts'
import type { OAuthFailureReason } from './chatgpt-auth-error.ts'
import { ChatGptAccountId, ChatGptCredential } from './credential-store.ts'

const clientId = 'app_EMoamEEZ73f0CkXaXp7hrann'
const origin = 'https://auth.openai.com'
const tokenUrl = `${origin}/oauth/token`
export const deviceRedirect = `${origin}/deviceauth/callback`
const accountClaim = 'https://api.openai.com/auth'
const profileClaim = 'https://api.openai.com/profile'

export const callbackPort = 1455
export const callbackPath = '/auth/callback'
export const browserRedirect = (port: number) => `http://localhost:${port}${callbackPath}`
export const deviceVerificationUrl = `${origin}/codex/device`

const secret = Schema.RedactedFromValue(Schema.NonEmptyString)

const tokenResponse = Schema.Struct({
  access_token: secret,
  refresh_token: secret,
  expires_in: Schema.Int.check(Schema.isGreaterThan(0)),
  id_token: Schema.optionalKey(Schema.String),
})

const emailPayload = Schema.StringFromBase64Url.pipe(
  Schema.decodeTo(
    Schema.fromJsonString(
      Schema.Struct({
        email: Schema.optionalKey(Schema.NonEmptyString),
        [profileClaim]: Schema.optionalKey(
          Schema.Struct({ email: Schema.optionalKey(Schema.NonEmptyString) }),
        ),
      }),
    ),
  ),
)

const decodeEmail = Schema.decodeUnknownOption(emailPayload)

const jwtPayload = Schema.StringFromBase64Url.pipe(
  Schema.decodeTo(
    Schema.fromJsonString(
      Schema.Struct({
        [accountClaim]: Schema.Struct({ chatgpt_account_id: ChatGptAccountId }),
      }),
    ),
  ),
)

const decodePayload = Schema.decodeUnknownOption(jwtPayload)

const deviceCode = Schema.Struct({
  device_auth_id: secret,
  user_code: secret,
  interval: Schema.optionalKey(
    Schema.Union([Schema.Finite, Schema.FiniteFromString]).check(Schema.isGreaterThanOrEqualTo(0)),
  ),
})

const deviceGrant = Schema.Struct({ authorization_code: secret, code_verifier: secret })

const oauthError = Schema.Struct({
  error: Schema.Union([Schema.String, Schema.Struct({ code: Schema.String })]),
})

type DeviceCode = typeof deviceCode.Type

type DeviceGrant = typeof deviceGrant.Type

type DevicePoll =
  | { readonly _tag: 'Pending' | 'SlowDown' }
  | {
      readonly _tag: 'Granted'
      readonly grant: DeviceGrant
    }

class OAuthFailure extends Data.TaggedError('OAuthFailure')<{
  readonly reason: OAuthFailureReason | 'Rejected'
}> {}

const failure = (reason: OAuthFailure['reason']) => new OAuthFailure({ reason })

const accountId = (token: Redacted.Redacted<string>) => {
  const parts = Redacted.value(token).split('.')

  return parts.length === 3
    ? Option.map(decodePayload(parts[1]), (payload) => payload[accountClaim].chatgpt_account_id)
    : Option.none()
}

const tokenEmail = (token: string | undefined) => {
  const payload = token?.split('.')[1]

  return payload === undefined
    ? undefined
    : Option.match(decodeEmail(payload), {
        onNone: () => undefined,
        onSome: (claims) => claims.email ?? claims[profileClaim]?.email,
      })
}

const readToken = Effect.fn(function* (token: typeof tokenResponse.Type) {
  const now = yield* Clock.currentTimeMillis
  const expiresAt = DateTime.make(now + token.expires_in * 1000)
  const account = accountId(token.access_token)

  if (Option.isNone(account) || Option.isNone(expiresAt)) {
    return yield* Effect.fail(failure('InvalidResponse'))
  }

  const email = tokenEmail(token.id_token) ?? tokenEmail(Redacted.value(token.access_token))

  return ChatGptCredential.make({
    accessToken: token.access_token,
    refreshToken: token.refresh_token,
    accountId: account.value,
    expiresAt: expiresAt.value,
    ...(email !== undefined && { email }),
  })
})

const received = (status: number) => status >= 200 && status < 300
const rejected = (status: number) => status === 400 || status === 401 || status === 403

const readJson =
  <S extends Schema.ConstraintDecoder<unknown>>(schema: S) =>
  (response: HttpClientResponse.HttpClientResponse) =>
    HttpClientResponse.schemaBodyJson(schema)(response).pipe(
      Effect.mapError(() => failure('InvalidResponse')),
    )

const readErrorCode = (response: HttpClientResponse.HttpClientResponse) =>
  readJson(oauthError)(response).pipe(
    Effect.map(({ error }) => (typeof error === 'string' ? error : error.code)),
    Effect.option,
  )

const refreshRejections = new Set([
  'invalid_grant',
  'refresh_token_expired',
  'refresh_token_invalidated',
  'refresh_token_reused',
])

const readTokenFailure = Effect.fn(function* (
  response: HttpClientResponse.HttpClientResponse,
  grant: 'authorization_code' | 'refresh_token',
) {
  if (rejected(response.status)) {
    if (grant === 'authorization_code') {
      return yield* Effect.fail(failure('Rejected'))
    }

    const code = yield* readErrorCode(response)

    if (Option.isSome(code) && refreshRejections.has(code.value)) {
      return yield* Effect.fail(failure('Rejected'))
    }
  }

  return yield* Effect.fail(failure('UnexpectedStatus'))
})

const readPoll = Effect.fn(function* (
  response: HttpClientResponse.HttpClientResponse,
): Effect.fn.Return<DevicePoll, OAuthFailure> {
  if (received(response.status)) {
    return { _tag: 'Granted', grant: yield* readJson(deviceGrant)(response) }
  }

  if (response.status === 403 || response.status === 404) {
    return { _tag: 'Pending' }
  }

  const code = Option.getOrUndefined(yield* readErrorCode(response))

  if (code === 'deviceauth_authorization_pending') {
    return { _tag: 'Pending' }
  }

  if (code === 'slow_down') {
    return { _tag: 'SlowDown' }
  }

  return yield* Effect.fail(failure(rejected(response.status) ? 'Rejected' : 'UnexpectedStatus'))
})

const authorizationNonce = () =>
  crypto.getRandomValues(new Uint8Array(32)).toBase64({ alphabet: 'base64url', omitPadding: true })

export const browserAuthorization = () => {
  const verifier = authorizationNonce()
  const state = authorizationNonce()

  return {
    state,
    verifier: Redacted.make(verifier),
    url: (redirectUri: string) => {
      const url = new URL(`${origin}/oauth/authorize`)

      url.search = new URLSearchParams({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: redirectUri,
        scope: 'openid profile email offline_access',
        code_challenge: new Bun.CryptoHasher('sha256').update(verifier).digest('base64url'),
        code_challenge_method: 'S256',
        state,
        id_token_add_organizations: 'true',
        codex_cli_simplified_flow: 'true',
        originator: 'harness',
      }).toString()

      return url.href
    },
  }
}

export const codexOAuth = (transport: HttpClient.HttpClient) => {
  const client = HttpClient.withScope(transport)

  const send = <A, E>(
    request: HttpClientRequest.HttpClientRequest,
    read: (response: HttpClientResponse.HttpClientResponse) => Effect.Effect<A, E>,
  ) =>
    client.execute(request).pipe(
      Effect.mapError(() => failure('Unavailable')),
      Effect.flatMap(read),
      Effect.scoped,
      Effect.timeoutOrElse({
        duration: '20 seconds',
        orElse: () => Effect.fail(failure('RequestTimeout')),
      }),
      Effect.withTracerEnabled(false),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: 'error' }),
    )

  const token = (grant: 'authorization_code' | 'refresh_token', params: Record<string, string>) =>
    send(
      HttpClientRequest.post(tokenUrl).pipe(
        HttpClientRequest.bodyUrlParams({ client_id: clientId, grant_type: grant, ...params }),
      ),
      (response) =>
        received(response.status)
          ? readJson(tokenResponse)(response).pipe(Effect.flatMap(readToken))
          : readTokenFailure(response, grant),
    )

  const exchange = (
    code: Redacted.Redacted<string>,
    verifier: Redacted.Redacted<string>,
    redirectUri: string,
  ) =>
    token('authorization_code', {
      code: Redacted.value(code),
      code_verifier: Redacted.value(verifier),
      redirect_uri: redirectUri,
    })

  const start = send(
    HttpClientRequest.post(`${origin}/api/accounts/deviceauth/usercode`).pipe(
      HttpClientRequest.bodyJsonUnsafe({ client_id: clientId }),
    ),
    Effect.fn(function* (response) {
      if (response.status === 404) {
        return yield* Effect.fail(new SignInFailed({ reason: 'DeviceUnavailable' }))
      }

      return received(response.status)
        ? yield* readJson(deviceCode)(response)
        : yield* Effect.fail(failure('UnexpectedStatus'))
    }),
  )

  const poll = (device: DeviceCode) =>
    send(
      HttpClientRequest.post(`${origin}/api/accounts/deviceauth/token`).pipe(
        HttpClientRequest.bodyJsonUnsafe({
          device_auth_id: Redacted.value(device.device_auth_id),
          user_code: Redacted.value(device.user_code),
        }),
      ),
      readPoll,
    )

  const awaitDeviceGrant = Effect.fn(function* (device: DeviceCode) {
    let interval = Math.max(1, device.interval ?? 5)

    while (true) {
      yield* Effect.sleep(Duration.seconds(interval))

      const result = yield* poll(device)

      if (result._tag === 'Granted') {
        return result.grant
      }

      if (result._tag === 'SlowDown') {
        interval += 5
      }
    }
  })

  return {
    exchange,
    start,
    awaitDeviceGrant,
    refresh: (refresh: Redacted.Redacted<string>) =>
      token('refresh_token', { refresh_token: Redacted.value(refresh) }),
  }
}
