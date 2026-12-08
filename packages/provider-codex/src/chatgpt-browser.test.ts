import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { Agent, request } from 'node:http'

import { DateTime, Deferred, Effect, Exit, Fiber, Layer, Option, Redacted } from 'effect'
import { TestClock } from 'effect/testing'

import {
  accountId,
  authLayer,
  form,
  run,
  tokenResponse,
  unexpected,
} from './chatgpt-auth.fixture.ts'
import { ChatGptAuth } from './chatgpt-auth.ts'
import { CredentialStore, StoreUnavailable } from './credential-store.ts'

const startSignIn = Effect.fn(function* (auth: ChatGptAuth['Service']) {
  const prompted = yield* Deferred.make<URL>()

  const attempt = yield* auth
    .signIn({
      method: 'Browser',
      onPrompt: ({ url }) => Deferred.succeed(prompted, new URL(url)).pipe(Effect.asVoid),
    })
    .pipe(Effect.exit, Effect.forkChild({ startImmediately: true }))

  const authorize = yield* Deferred.await(prompted)

  const redirect = new URL(authorize.searchParams.get('redirect_uri') ?? '')
  const callback = new URL(redirect.href)

  callback.searchParams.set('state', authorize.searchParams.get('state') ?? '')

  return { authorize, redirect, callback, attempt }
})

const get = (url: URL, params: Record<string, string>) =>
  Effect.tryPromise({
    try: async (signal) => {
      const callback = new URL(url)

      for (const [key, value] of Object.entries(params)) {
        callback.searchParams.set(key, value)
      }

      const response = await fetch(callback, { signal })

      return { status: response.status, body: await response.text() }
    },
    catch: (cause) => cause,
  }).pipe(Effect.orDie)

const occupyPort = Effect.acquireRelease(
  Effect.sync(() =>
    Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      reusePort: false,
      fetch: () => new Response(null, { status: 204 }),
    }),
  ),
  (server) => Effect.promise(() => server.stop(true)),
)

const freePort = occupyPort.pipe(
  Effect.map((server) => Number(server.url.port)),
  Effect.scoped,
)

test('exchanges the advertised browser redirect with PKCE and signs in again on the same port', async () => {
  const observed = await run(
    Effect.gen(function* () {
      const requests: Array<Record<string, string>> = []
      const port = yield* freePort

      const layer = authLayer(
        (request) =>
          Effect.sync(() => {
            requests.push(form(request))

            return tokenResponse()
          }),
        CredentialStore.layerMemory(Redacted.make('unreadable entry')),
        port,
      )

      return yield* Effect.gen(function* () {
        const auth = yield* ChatGptAuth
        const store = yield* CredentialStore
        const first = yield* startSignIn(auth)
        const wrongState = yield* get(first.callback, { state: 'wrong-state', code: 'wrong-code' })
        const exchangedWrongState = requests.length
        const success = yield* get(first.callback, { code: 'first-code' })
        const firstResult = yield* Fiber.join(first.attempt)

        const closed = yield* Effect.tryPromise((signal) => fetch(first.redirect, { signal })).pipe(
          Effect.result,
        )

        const second = yield* startSignIn(auth)
        const again = yield* get(second.callback, { code: 'second-code' })
        const secondResult = yield* Fiber.join(second.attempt)

        return {
          first,
          wrongState,
          exchangedWrongState,
          success,
          firstResult,
          closed,
          second,
          again,
          secondResult,
          requests,
          saved: yield* store.get(accountId),
          port,
        }
      }).pipe(Effect.provide(layer))
    }),
  )

  const verifier = observed.requests[0]?.code_verifier ?? ''

  expect(observed.wrongState.status).toBe(400)
  expect(observed.exchangedWrongState).toBe(0)
  expect(observed.first.authorize.href).toStartWith('https://auth.openai.com/oauth/authorize?')
  expect(observed.first.redirect.href).toBe(`http://localhost:${observed.port}/auth/callback`)
  expect(observed.first.authorize.searchParams.get('code_challenge_method')).toBe('S256')
  expect(verifier).toMatch(/^[A-Za-z0-9_-]{43,128}$/)

  expect(observed.first.authorize.searchParams.get('code_challenge')).toBe(
    createHash('sha256').update(verifier).digest('base64url'),
  )

  expect(observed.requests).toEqual([
    {
      client_id: 'app_EMoamEEZ73f0CkXaXp7hrann',
      grant_type: 'authorization_code',
      code: 'first-code',
      code_verifier: verifier,
      redirect_uri: observed.first.redirect.href,
    },
    expect.objectContaining({ code: 'second-code', redirect_uri: observed.first.redirect.href }),
  ])

  expect(observed.success).toEqual({
    status: 200,
    body: 'Signed in to ChatGPT. Return to Harness.',
  })

  expect(observed.firstResult).toMatchObject(
    Exit.succeed({
      _tag: 'SignedIn',
      accountId: 'acct-test',
      expiresAt: DateTime.makeUnsafe(600_000),
    }),
  )

  expect(observed.closed._tag).toBe('Failure')
  expect(observed.second.redirect.href).toBe(observed.first.redirect.href)
  expect(observed.again.status).toBe(200)
  expect(observed.secondResult).toEqual(observed.firstResult)

  expect(
    Option.map(observed.saved, (credential) => Redacted.value(credential.refreshToken)),
  ).toEqual(Option.some('rotated-refresh-fixture'))
})

test('reports a failed token exchange to the browser and ignores a late denial', async () => {
  const observed = await run(
    Effect.gen(function* () {
      const exchanging = yield* Deferred.make<void>()
      const rejected = yield* Deferred.make<void>()

      const layer = authLayer(() =>
        Deferred.succeed(exchanging, undefined).pipe(
          Effect.andThen(Deferred.await(rejected)),
          Effect.as(new Response(null, { status: 400 })),
        ),
      )

      return yield* Effect.gen(function* () {
        const flow = yield* startSignIn(yield* ChatGptAuth)

        const pending = yield* get(flow.callback, { code: 'will-be-rejected' }).pipe(
          Effect.forkChild(),
        )

        yield* Deferred.await(exchanging)

        const late = yield* get(flow.callback, { error: 'access_denied' })

        yield* Deferred.succeed(rejected, undefined)

        return {
          late,
          response: yield* Fiber.join(pending),
          result: Exit.findErrorOption(yield* Fiber.join(flow.attempt)),
        }
      }).pipe(Effect.provide(layer))
    }),
  )

  expect(observed.late.status).toBe(409)

  expect(observed.response).toEqual({
    status: 502,
    body: 'Could not complete ChatGPT sign-in. Return to Harness.',
  })

  expect(observed.result).toMatchObject(Option.some({ _tag: 'SignInFailed', reason: 'Rejected' }))
})

test('reports browser denial without exchanging a code', async () => {
  const observed = await run(
    Effect.gen(function* () {
      const flow = yield* startSignIn(yield* ChatGptAuth)
      const response = yield* get(flow.callback, { error: 'access_denied' })

      return { response, result: Exit.findErrorOption(yield* Fiber.join(flow.attempt)) }
    }).pipe(Effect.provide(authLayer(unexpected))),
  )

  expect(observed.response.status).toBe(400)
  expect(observed.result).toMatchObject(Option.some({ _tag: 'SignInFailed', reason: 'Denied' }))
})

test('does not let a pending browser sign-in undo sign-out', async () => {
  const observed = await run(
    Effect.gen(function* () {
      const auth = yield* ChatGptAuth
      const pending = yield* startSignIn(auth)

      yield* auth.signOut()

      const response = yield* get(pending.callback, { code: 'signed-out' })
      const failure = Exit.findErrorOption(yield* Fiber.join(pending.attempt))

      return { response, failure, status: yield* auth.status }
    }).pipe(Effect.provide(authLayer(() => Effect.sync(tokenResponse)))),
  )

  expect(observed.response.status).toBe(502)

  expect(observed.failure).toMatchObject(
    Option.some({ _tag: 'SignInFailed', reason: 'Superseded' }),
  )

  expect(observed.status).toEqual({ _tag: 'SignedOut' })
})

const failingDelete = Layer.effect(
  CredentialStore,
  Effect.gen(function* () {
    const store = yield* CredentialStore

    return CredentialStore.of({
      ...store,
      clear: Effect.fail(new StoreUnavailable({ reason: 'Delete' })),
    })
  }),
).pipe(Layer.provide(CredentialStore.layerMemory()))

test('supersedes a pending browser sign-in even when the sign-out delete fails', async () => {
  const observed = await run(
    Effect.gen(function* () {
      const auth = yield* ChatGptAuth
      const pending = yield* startSignIn(auth)
      const signOut = yield* Effect.flip(auth.signOut())

      yield* get(pending.callback, { code: 'signed-out' })

      return { signOut, failure: Exit.findErrorOption(yield* Fiber.join(pending.attempt)) }
    }).pipe(Effect.provide(authLayer(() => Effect.sync(tokenResponse), failingDelete))),
  )

  expect(observed.signOut).toMatchObject({ _tag: 'StoreUnavailable', reason: 'Delete' })

  expect(observed.failure).toMatchObject(
    Option.some({ _tag: 'SignInFailed', reason: 'Superseded' }),
  )
})

test('reports an occupied callback port before prompting', async () => {
  const error = await run(
    Effect.gen(function* () {
      const server = yield* occupyPort

      return yield* Effect.gen(function* () {
        const auth = yield* ChatGptAuth

        return yield* Effect.flip(auth.signIn({ method: 'Browser', onPrompt: unexpected }))
      }).pipe(
        Effect.provide(
          authLayer(unexpected, CredentialStore.layerMemory(), Number(server.url.port)),
        ),
      )
    }).pipe(Effect.scoped),
  )

  expect(error).toMatchObject({ _tag: 'SignInFailed', reason: 'CallbackUnavailable' })
})

const keepAlive = Effect.fn(function* (redirect: URL) {
  const agent = yield* Effect.acquireRelease(
    Effect.sync(() => new Agent({ keepAlive: true })),
    (agent) => Effect.sync(() => agent.destroy()),
  )

  return yield* Effect.promise(
    () =>
      new Promise<{ closed: Promise<void> }>((resolve, reject) => {
        const closed = Promise.withResolvers<void>()

        const req = request(redirect, { agent }, (response) => {
          response.on('end', () => resolve({ closed: closed.promise }))

          response.resume()
        })

        req.on('socket', (socket) => socket.once('close', () => closed.resolve()))

        req.on('error', reject)

        req.end()
      }),
  )
})

test('expires an unanswered browser sign-in, closes idle connections, and releases the port', async () => {
  const observed = await run(
    Effect.gen(function* () {
      const port = yield* freePort

      return yield* Effect.gen(function* () {
        const auth = yield* ChatGptAuth
        const first = yield* startSignIn(auth)
        const { closed } = yield* keepAlive(first.redirect)

        yield* TestClock.adjust('15 minutes')

        const timeout = Exit.findErrorOption(yield* Fiber.join(first.attempt))

        yield* Effect.promise(() => closed)

        const second = yield* startSignIn(auth)
        const response = yield* get(second.callback, { code: 'after-timeout' })

        return { timeout, response, result: yield* Fiber.join(second.attempt) }
      }).pipe(
        Effect.scoped,
        Effect.provide(
          authLayer(() => Effect.sync(tokenResponse), CredentialStore.layerMemory(), port),
        ),
      )
    }),
  )

  expect(observed.timeout).toMatchObject(Option.some({ _tag: 'SignInFailed', reason: 'TimedOut' }))
  expect(observed.response.status).toBe(200)
  expect(observed.result._tag).toBe('Success')
})
