import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'

import {
  Cause,
  Clock,
  DateTime,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Redacted,
} from 'effect'
import { Base64Url } from 'effect/encoding'
import { HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http'
import { TestClock } from 'effect/testing'

import { ChatGptAuth } from './chatgpt-auth.ts'
import { ChatGptAccountId, CredentialStore } from './credential-store.ts'

const jwt = (account: string) => {
  const payload = Base64Url.encode(
    JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: account } }),
  )

  return `eyJhbGciOiJSUzI1NiJ9.${payload}.test-signature`
}

const accountId = ChatGptAccountId.make('acct-test')
const oldAccountId = ChatGptAccountId.make('acct-before')
const accessToken = jwt(accountId)
const oldAccess = jwt(oldAccountId)
const oldRefresh = 'old-refresh-fixture'
const nextRefresh = 'rotated-refresh-fixture'
const expiresAt = 120_000

const entry = Redacted.make(
  JSON.stringify({
    _tag: 'ChatGptCredential',
    accessToken: oldAccess,
    refreshToken: oldRefresh,
    accountId: oldAccountId,
    expiresAt,
  }),
)

const tokenResponse = () =>
  Response.json({ access_token: accessToken, refresh_token: nextRefresh, expires_in: 600 })

const unexpected = () => Effect.die(new Error('Unexpected OAuth request'))

type OAuthEndpoint = (request: Request) => Effect.Effect<Response>

const authLayer = (respond: OAuthEndpoint, initial?: Redacted.Redacted<string>) =>
  ChatGptAuth.layer.pipe(
    Layer.provideMerge(CredentialStore.layerMemory(initial)),
    Layer.provide(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request, _url, signal) =>
          HttpClientRequest.toWeb(request, { signal }).pipe(
            Effect.orDie,
            Effect.flatMap(respond),
            Effect.map((response) => HttpClientResponse.fromWeb(request, response)),
          ),
        ),
      ),
    ),
  )

const run = <A, E>(scenario: Effect.Effect<A, E>) =>
  Effect.runPromise(scenario.pipe(Effect.provide(TestClock.layer()), Effect.timeout('5 seconds')))

const form = (request: Request) =>
  Effect.promise(async () => Object.fromEntries(new URLSearchParams(await request.text())))

const browser = await run(
  Effect.gen(function* () {
    const requests: Array<{ url: string; method: string; params: Record<string, string> }> = []
    const callbacks: Array<number> = []
    let authorizeUrl = new URL('about:blank')
    let exchangesAfterWrongState = -1

    const layer = authLayer(
      Effect.fn(function* (request) {
        requests.push({ url: request.url, method: request.method, params: yield* form(request) })

        return tokenResponse()
      }),
    )

    const saved = yield* Effect.gen(function* () {
      const auth = yield* ChatGptAuth

      yield* auth.signIn({
        method: 'Browser',
        onPrompt: (prompt) =>
          Effect.promise(async () => {
            authorizeUrl = new URL(prompt.url)

            const callback = new URL('http://127.0.0.1:1455/auth/callback')

            callback.searchParams.set('state', 'not-the-issued-state')

            callback.searchParams.set('code', 'wrong-code')

            const wrong = await fetch(callback)

            await wrong.text()

            callbacks.push(wrong.status)

            exchangesAfterWrongState = requests.length

            callback.searchParams.set('state', authorizeUrl.searchParams.get('state') ?? '')

            callback.searchParams.set('code', 'browser-code')

            const right = await fetch(callback)

            await right.text()

            callbacks.push(right.status)
          }),
      })

      return yield* (yield* CredentialStore).get
    }).pipe(Effect.provide(layer))

    const closed = yield* Effect.tryPromise(() =>
      fetch('http://127.0.0.1:1455/auth/callback'),
    ).pipe(Effect.result)

    return { authorizeUrl, requests, callbacks, exchangesAfterWrongState, saved, closed }
  }),
)

test('rejects a wrong browser state without exchanging the code', () => {
  expect(browser.callbacks).toEqual([400, 200])
  expect(browser.exchangesAfterWrongState).toBe(0)
})

test('exchanges the browser code with its PKCE verifier and saves the credential', () => {
  const verifier = browser.requests[0]?.params.code_verifier ?? ''

  expect(verifier).toMatch(/^[A-Za-z0-9_-]{43,128}$/)
  expect(browser.authorizeUrl.hostname).toBe('auth.openai.com')
  expect(browser.authorizeUrl.pathname).toBe('/oauth/authorize')
  expect(browser.authorizeUrl.searchParams.get('code_challenge_method')).toBe('S256')

  expect(browser.authorizeUrl.searchParams.get('code_challenge')).toBe(
    createHash('sha256').update(verifier).digest('base64url'),
  )

  expect(browser.requests).toEqual([
    {
      url: 'https://auth.openai.com/oauth/token',
      method: 'POST',
      params: {
        client_id: 'app_EMoamEEZ73f0CkXaXp7hrann',
        grant_type: 'authorization_code',
        code: 'browser-code',
        code_verifier: verifier,
        redirect_uri: 'http://localhost:1455/auth/callback',
      },
    },
  ])

  expect(Option.getOrUndefined(browser.saved)).toMatchObject({
    accountId: 'acct-test',
    expiresAt: DateTime.makeUnsafe(600_000),
    accessToken: Redacted.make(accessToken),
    refreshToken: Redacted.make(nextRefresh),
  })

  expect(browser.closed._tag).toBe('Failure')
})

const device = await run(
  Effect.gen(function* () {
    const polls: Array<{ time: number; body: unknown }> = []
    const prompted = yield* Deferred.make<{ url: string; code: string }>()

    const layer = authLayer(
      Effect.fn(function* (request) {
        switch (new URL(request.url).pathname) {
          case '/api/accounts/deviceauth/usercode':
            return Response.json({
              device_auth_id: 'device-id',
              user_code: 'DEV-CODE',
              interval: '2',
            })
          case '/api/accounts/deviceauth/token': {
            const body: unknown = yield* Effect.promise(() => request.json())
            const time = yield* Clock.currentTimeMillis

            polls.push({ time, body })

            if (polls.length === 1) {
              return new Response(null, { status: 403 })
            }

            if (polls.length === 2) {
              return Response.json({ error: { code: 'slow_down' } }, { status: 429 })
            }

            return Response.json({
              authorization_code: 'device-grant',
              code_verifier: 'device-verifier',
            })
          }
          case '/oauth/token': {
            const params = yield* form(request)

            if (
              params.code === 'device-grant' &&
              params.code_verifier === 'device-verifier' &&
              params.redirect_uri === 'https://auth.openai.com/deviceauth/callback'
            ) {
              return tokenResponse()
            }

            return new Response(null, { status: 400 })
          }
          default:
            return yield* unexpected()
        }
      }),
    )

    return yield* Effect.gen(function* () {
      const auth = yield* ChatGptAuth

      const signIn = yield* auth
        .signIn({
          method: 'Device',
          onPrompt: (prompt) =>
            prompt._tag === 'Device'
              ? Deferred.succeed(prompted, {
                  url: prompt.url,
                  code: Redacted.value(prompt.userCode),
                }).pipe(Effect.asVoid)
              : unexpected(),
        })
        .pipe(Effect.forkChild({ startImmediately: true }))

      const prompt = yield* Deferred.await(prompted)

      yield* TestClock.adjust('11 seconds')

      const signedIn = yield* Fiber.join(signIn)

      return { prompt, polls, signedIn, access: yield* auth.credential }
    }).pipe(Effect.provide(layer))
  }),
)

test('polls a device code at the requested pace and backs off before exchanging the grant', () => {
  expect(device.prompt).toEqual({ url: 'https://auth.openai.com/codex/device', code: 'DEV-CODE' })

  expect(device.polls).toEqual(
    [2000, 4000, 11_000].map((time) => ({
      time,
      body: {
        device_auth_id: 'device-id',
        user_code: 'DEV-CODE',
      },
    })),
  )

  expect(device.signedIn).toEqual({
    _tag: 'SignedIn',
    accountId,
    expiresAt: DateTime.makeUnsafe(611_000),
  })

  expect(device.access).toEqual({ accountId, accessToken: Redacted.make(accessToken) })
})

const renewal = await run(
  Effect.gen(function* () {
    const requests: Array<Record<string, string>> = []

    const layer = authLayer(
      Effect.fn(function* (request) {
        requests.push(yield* form(request))

        return tokenResponse()
      }),
      entry,
    )

    return yield* Effect.gen(function* () {
      const auth = yield* ChatGptAuth
      const store = yield* CredentialStore
      const fresh = yield* auth.credential
      const callsWhileFresh = requests.length

      yield* TestClock.adjust('61 seconds')

      const nearExpiry = yield* auth.status
      const callsAfterStatus = requests.length
      const renewed = yield* auth.credential
      const saved = yield* store.get

      yield* auth.signOut

      return {
        fresh,
        callsWhileFresh,
        nearExpiry,
        callsAfterStatus,
        renewed,
        saved,
        requests,
        signedOut: yield* auth.status,
      }
    }).pipe(Effect.provide(layer))
  }),
)

test('returns a fresh token without a refresh and keeps status read-only near expiry', () => {
  expect(renewal.fresh).toEqual({ accountId: oldAccountId, accessToken: Redacted.make(oldAccess) })
  expect(renewal.callsWhileFresh).toBe(0)

  expect(renewal.nearExpiry).toEqual({
    _tag: 'SignedIn',
    accountId: oldAccountId,
    expiresAt: DateTime.makeUnsafe(120_000),
  })

  expect(renewal.callsAfterStatus).toBe(0)
})

test('refreshes a still-valid token near expiry and stores its replacement', () => {
  expect(renewal.requests).toEqual([
    {
      client_id: 'app_EMoamEEZ73f0CkXaXp7hrann',
      grant_type: 'refresh_token',
      refresh_token: oldRefresh,
    },
  ])

  expect(renewal.renewed).toEqual({ accountId, accessToken: Redacted.make(accessToken) })

  expect(Option.getOrUndefined(renewal.saved)).toMatchObject({
    expiresAt: DateTime.makeUnsafe(661_000),
    refreshToken: Redacted.make(nextRefresh),
  })
})

test('signs out by removing the saved credential', () => {
  expect(renewal.signedOut).toEqual({ _tag: 'SignedOut' })
})

const together = (response: () => Response) =>
  run(
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>()
      const complete = yield* Deferred.make<void>()
      let requests = 0

      const layer = authLayer(
        Effect.fn(function* () {
          requests += 1

          yield* Deferred.succeed(entered, undefined)

          yield* Deferred.await(complete)

          return response()
        }),
        entry,
      )

      return yield* Effect.gen(function* () {
        const auth = yield* ChatGptAuth

        yield* TestClock.setTime(120_000)

        const first = yield* auth.credential.pipe(
          Effect.exit,
          Effect.forkChild({ startImmediately: true }),
        )

        yield* Deferred.await(entered)

        const second = yield* auth.credential.pipe(
          Effect.exit,
          Effect.forkChild({ startImmediately: true }),
        )

        const third = yield* auth.credential.pipe(
          Effect.exit,
          Effect.forkChild({ startImmediately: true }),
        )

        yield* Deferred.succeed(complete, undefined)

        const results = yield* Effect.all([
          Fiber.join(first),
          Fiber.join(second),
          Fiber.join(third),
        ])

        return { results, requests, status: yield* auth.status }
      }).pipe(Effect.provide(layer))
    }),
  )

const parallelSuccess = await together(tokenResponse)

const malformed = await together(() =>
  Response.json({ access_token: oldAccess, refresh_token: oldRefresh, expires_in: oldRefresh }),
)

const describeError = (result: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(result) ? Cause.pretty(result.cause) : ''

test('shares a single refresh across concurrent callers', () => {
  const success = Exit.succeed({ accountId, accessToken: Redacted.make(accessToken) })

  expect(parallelSuccess.requests).toBe(1)
  expect(parallelSuccess.results).toEqual([success, success, success])
})

test('shares a malformed refresh failure, preserves the credential, and redacts diagnostics', () => {
  const failure = Option.some({ _tag: 'RefreshFailed', reason: 'InvalidResponse' })

  const errors = malformed.results.map((result) =>
    Exit.isFailure(result) ? Cause.findErrorOption(result.cause) : Option.none(),
  )

  const diagnostics = malformed.results.map(describeError).join('\n')

  expect(malformed.requests).toBe(1)
  expect(errors).toMatchObject([failure, failure, failure])

  expect(malformed.status).toEqual({
    _tag: 'SignedIn',
    accountId: oldAccountId,
    expiresAt: DateTime.makeUnsafe(120_000),
  })

  expect(diagnostics).not.toContain(oldAccess)
  expect(diagnostics).not.toContain(oldRefresh)
})

const rejected = await run(
  Effect.gen(function* () {
    const auth = yield* ChatGptAuth

    yield* TestClock.setTime(120_000)

    const denied = yield* Effect.flip(auth.credential)
    const later = yield* Effect.flip(auth.credential)

    return { denied, later, status: yield* auth.status }
  }).pipe(
    Effect.provide(
      authLayer(
        () =>
          Effect.sync(() =>
            Response.json({ error: 'invalid_grant', description: oldRefresh }, { status: 401 }),
          ),
        entry,
      ),
    ),
  ),
)

test('removes the credential after the server rejects a refresh', () => {
  expect(rejected.denied).toMatchObject({ _tag: 'SignedOut', reason: 'RefreshRejected' })
  expect(rejected.later).toMatchObject({ _tag: 'SignedOut', reason: 'NoCredential' })
  expect(rejected.status).toEqual({ _tag: 'SignedOut' })
})

const corrupt = await run(
  Effect.gen(function* () {
    const auth = yield* ChatGptAuth

    return { status: yield* auth.status, error: yield* Effect.flip(auth.credential) }
  }).pipe(Effect.provide(authLayer(unexpected, Redacted.make('{"unreadable":')))),
)

test('reports signed out when the saved JSON is corrupt', () => {
  expect(corrupt.status).toEqual({ _tag: 'SignedOut' })
  expect(corrupt.error).toMatchObject({ _tag: 'SignedOut', reason: 'NoCredential' })
})
