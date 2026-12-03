import { createHash, randomBytes } from 'node:crypto'

import { Clock, Data, DateTime, Duration, Effect, Option, Redacted, Schema } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http'

import type { OAuthFailureReason } from './chatgpt-auth-error.ts'
import { ChatGptAccountId, ChatGptCredential } from './credential-store.ts'

const clientId = 'app_EMoamEEZ73f0CkXaXp7hrann'
const origin = 'https://auth.openai.com'
const tokenUrl = `${origin}/oauth/token`
const deviceRedirect = `${origin}/deviceauth/callback`
const accountClaim = 'https://api.openai.com/auth'

export const callbackPort = 1455
export const callbackPath = '/auth/callback'
const browserRedirect = `http://localhost:${callbackPort}${callbackPath}`
export const deviceVerificationUrl = `${origin}/codex/device`

const secret = Schema.RedactedFromValue(Schema.NonEmptyString)

const tokenResponse = Schema.Struct({
  access_token: secret,
  refresh_token: secret,
  expires_in: Schema.Int.check(Schema.isGreaterThan(0)),
})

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

const deviceError = Schema.Struct({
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

const readToken = Effect.fn(function* (token: typeof tokenResponse.Type) {
  const now = yield* Clock.currentTimeMillis
  const expiresAt = DateTime.make(now + token.expires_in * 1000)
  const account = accountId(token.access_token)

  if (Option.isNone(account) || Option.isNone(expiresAt)) {
    return yield* Effect.fail(failure('InvalidResponse'))
  }

  return ChatGptCredential.make({
    accessToken: token.access_token,
    refreshToken: token.refresh_token,
    accountId: account.value,
    expiresAt: expiresAt.value,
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

const readPoll = Effect.fn(function* (
  response: HttpClientResponse.HttpClientResponse,
): Effect.fn.Return<DevicePoll, OAuthFailure> {
  if (received(response.status)) {
    return { _tag: 'Granted', grant: yield* readJson(deviceGrant)(response) }
  }

  if (response.status === 403 || response.status === 404) {
    return { _tag: 'Pending' }
  }

  const detail = yield* readJson(deviceError)(response).pipe(Effect.option)

  if (Option.isSome(detail)) {
    const { error } = detail.value
    const code = typeof error === 'string' ? error : error.code

    if (code === 'deviceauth_authorization_pending') {
      return { _tag: 'Pending' }
    }

    if (code === 'slow_down') {
      return { _tag: 'SlowDown' }
    }
  }

  return yield* Effect.fail(failure(rejected(response.status) ? 'Rejected' : 'UnexpectedStatus'))
})

export const browserAuthorization = () => {
  const verifier = randomBytes(32).toString('base64url')
  const state = randomBytes(32).toString('base64url')
  const url = new URL(`${origin}/oauth/authorize`)

  url.search = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: browserRedirect,
    scope: 'openid profile email offline_access',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    state,
    id_token_add_organizations: 'true',
    codex_cli_simplified_flow: 'true',
    originator: 'harness',
  }).toString()

  return { url: url.href, state, verifier: Redacted.make(verifier) }
}

export const codexOAuth = (transport: HttpClient.HttpClient) => {
  const client = HttpClient.withScope(transport)

  const send = <A>(
    request: HttpClientRequest.HttpClientRequest,
    read: (response: HttpClientResponse.HttpClientResponse) => Effect.Effect<A, OAuthFailure>,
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

  const token = (params: Record<string, string>) =>
    send(
      HttpClientRequest.post(tokenUrl).pipe(
        HttpClientRequest.bodyUrlParams({ client_id: clientId, ...params }),
      ),
      (response) => {
        if (received(response.status)) {
          return readJson(tokenResponse)(response).pipe(Effect.flatMap(readToken))
        }

        return Effect.fail(failure(rejected(response.status) ? 'Rejected' : 'UnexpectedStatus'))
      },
    )

  const exchange = (
    method: 'Browser' | 'Device',
    code: Redacted.Redacted<string>,
    verifier: Redacted.Redacted<string>,
  ) =>
    token({
      grant_type: 'authorization_code',
      code: Redacted.value(code),
      code_verifier: Redacted.value(verifier),
      redirect_uri: method === 'Browser' ? browserRedirect : deviceRedirect,
    })

  const start = send(
    HttpClientRequest.post(`${origin}/api/accounts/deviceauth/usercode`).pipe(
      HttpClientRequest.bodyJsonUnsafe({ client_id: clientId }),
    ),
    (response) =>
      received(response.status)
        ? readJson(deviceCode)(response)
        : Effect.fail(failure('UnexpectedStatus')),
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
      token({ grant_type: 'refresh_token', refresh_token: Redacted.value(refresh) }),
  }
}
