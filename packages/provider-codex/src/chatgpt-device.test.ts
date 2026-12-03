import { expect, test } from 'bun:test'

import { Clock, DateTime, Deferred, Effect, Fiber, Redacted } from 'effect'
import { TestClock } from 'effect/testing'

import {
  accessToken,
  accountId,
  authLayer,
  bodyText,
  form,
  run,
  tokenResponse,
  unexpected,
} from './chatgpt-auth.fixture.ts'
import { ChatGptAuth } from './chatgpt-auth.ts'

test('reports that device sign-in is unavailable when device start returns 404', async () => {
  const error = await run(
    Effect.gen(function* () {
      const auth = yield* ChatGptAuth

      return yield* Effect.flip(auth.signIn({ method: 'Device', onPrompt: unexpected }))
    }).pipe(Effect.provide(authLayer(() => Effect.succeed(new Response(null, { status: 404 }))))),
  )

  expect(error).toMatchObject({ _tag: 'SignInFailed', reason: 'DeviceUnavailable' })
})

const deviceFlow = () =>
  run(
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
              const body: unknown = JSON.parse(bodyText(request))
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
              const params = form(request)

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

test('polls a device code at the requested pace and backs off before exchanging the grant', async () => {
  const device = await deviceFlow()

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

  expect(device.access.accountId).toEqual(accountId)
  expect(Redacted.value(device.access.accessToken)).toBe(accessToken)
})
