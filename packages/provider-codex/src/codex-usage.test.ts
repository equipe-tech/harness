import { expect, test } from 'bun:test'

import { ModelProvider } from '@harness/agent-loop/model-provider'
import { Deferred, Effect, Fiber, Option } from 'effect'
import { FetchHttpClient } from 'effect/http'
import { TestClock } from 'effect/testing'

import { ChatGptAuth } from './chatgpt-auth.ts'
import { ChatGptAccountId } from './credential-store.ts'
import { accessToken, addAccount, backendLayer, execute } from './provider-codex.fixture.ts'

const probe = Effect.fnUntraced(function* (id = 'acct-fixture') {
  const provider = yield* ModelProvider

  if (!provider.probeUsage) {
    return yield* Effect.die('Missing Codex usage probe')
  }

  return yield* provider.probeUsage({ provider: 'Codex', id, label: 'fixture' })
})

const primary = { used_percent: 0.1, reset_at: 18_000, limit_window_seconds: 18_000 }
const secondary = { used_percent: 99.99, reset_at: 604_800, limit_window_seconds: 604_800 }

test('reads only the selected account and normalizes both windows without exposing credits or traces', async () => {
  const requests: Array<unknown> = []

  const backend = backendLayer((incoming) =>
    Effect.gen(function* () {
      const options = yield* Effect.serviceOption(FetchHttpClient.RequestInit)

      requests.push({
        url: incoming.url,
        method: incoming.method,
        bearer: incoming.headers.get('authorization') === `Bearer ${accessToken('acct-second')}`,
        account: incoming.headers.get('chatgpt-account-id'),
        trace: incoming.headers.has('traceparent'),
        redirect: Option.getOrUndefined(options)?.redirect,
      })

      return Response.json({
        account_id: 'acct-second',
        plan_type: 'plus',
        credits: { balance: 'secret' },
        rate_limit: { primary_window: primary, secondary_window: secondary },
      })
    }),
  )

  const report = await execute(
    Effect.gen(function* () {
      yield* addAccount('acct-second', 0)

      yield* TestClock.setTime(1234)

      return yield* probe('acct-second')
    }).pipe(Effect.provide(backend)),
  )

  expect(requests).toEqual([
    {
      url: 'https://chatgpt.com/backend-api/wham/usage',
      method: 'GET',
      bearer: true,
      account: 'acct-second',
      trace: false,
      redirect: 'error',
    },
  ])

  expect(report).toEqual({
    health: { status: 'Ready', plan: 'plus', checkedAt: 1234 },
    windows: [
      { window: 300, usedPercent: 1, resetsAt: 18_000_000, observedAt: 1234 },
      { window: 10_080, usedPercent: 99, resetsAt: 604_800_000, observedAt: 1234 },
    ],
  })
})

const read = (response: Response) =>
  execute(probe().pipe(Effect.provide(backendLayer(() => Effect.succeed(response)))))

test.each([
  ['explicitly absent', { secondary_window: null }, 300],
  ['omitted', {}, undefined],
  ['malformed', { secondary_window: {} }, undefined],
] as const)(
  'distinguishes an %s secondary window in a valid primary report',
  async (_, fields, sole) => {
    const report = await read(Response.json({ rate_limit: { primary_window: primary, ...fields } }))

    expect(report.health.status).toBe('Ready')
    expect(report.health.soleWindowMinutes).toBe(sole)
  },
)

test('discards the report and plan of a different account', async () => {
  expect(
    await read(
      Response.json({
        account_id: 'acct-other',
        plan_type: 'pro',
        rate_limit: { primary_window: primary },
      }),
    ),
  ).toEqual({ health: { status: 'Unavailable', checkedAt: 0 }, windows: [] })
})

test('drops malformed windows independently and never rounds fractional minutes into a new window', async () => {
  expect(
    await read(
      Response.json({
        plan_type: 'private data',
        rate_limit: {
          primary_window: { ...primary, limit_window_seconds: 18_001 },
          secondary_window: { ...secondary, used_percent: 100 },
        },
      }),
    ),
  ).toEqual({
    health: { status: 'Ready', checkedAt: 0 },
    windows: [{ window: 10_080, usedPercent: 100, resetsAt: 604_800_000, observedAt: 0 }],
  })

  expect(
    await read(
      Response.json({
        rate_limit: {
          primary_window: { ...primary, used_percent: 101 },
          secondary_window: { ...secondary, reset_at: Number.MAX_SAFE_INTEGER },
        },
      }),
    ),
  ).toEqual({ health: { status: 'Unavailable', checkedAt: 0 }, windows: [] })
})

test('does not fall back to the default credential when the selected account is missing', async () => {
  const report = await execute(
    probe('missing').pipe(Effect.provide(backendLayer(() => Effect.die('Unexpected request')))),
  )

  expect(report).toEqual({ health: { status: 'SignedOut', checkedAt: 0 }, windows: [] })
})

test('reports a rejected expired token as unavailable without refreshing, retrying or signing out', async () => {
  const methods: Array<string> = []

  const result = await execute(
    Effect.gen(function* () {
      yield* addAccount('expired', 0)

      const report = yield* probe('expired')
      const provider = yield* ModelProvider
      const accounts = yield* provider.accounts?.() ?? Effect.succeed([])

      return { report, ids: accounts.map(({ id }) => id) }
    }).pipe(
      Effect.provide(
        backendLayer((incoming) =>
          Effect.sync(() => {
            methods.push(incoming.method)

            return new Response('secret', { status: 401 })
          }),
        ),
      ),
    ),
  )

  expect(methods).toEqual(['GET'])

  expect(result).toEqual({
    report: { health: { status: 'Unavailable', checkedAt: 0 }, windows: [] },
    ids: ['acct-fixture', 'expired'],
  })
})

test('reports a 429 deadline relative to receipt without retrying or returning the error body', async () => {
  const methods: Array<string> = []

  const report = await execute(
    TestClock.setTime(2500).pipe(
      Effect.andThen(probe()),
      Effect.provide(
        backendLayer((incoming) =>
          Effect.sync(() => {
            methods.push(incoming.method)

            return new Response('secret', { status: 429, headers: { 'retry-after': '12' } })
          }),
        ),
      ),
    ),
  )

  expect(methods).toEqual(['GET'])

  expect(report).toEqual({
    health: { status: 'RateLimited', checkedAt: 2500, retryAt: 14_500 },
    windows: [],
  })
})

const limited = (value: string) =>
  read(new Response(null, { status: 429, headers: { 'retry-after': value } }))

test('accepts an HTTP retry date but drops invalid or overflowing delays', async () => {
  expect((await limited('Thu, 01 Jan 1970 00:00:30 GMT')).health.retryAt).toBe(30_000)

  expect((await limited('1.5')).health).toEqual({ status: 'RateLimited', checkedAt: 0 })

  expect((await limited('9007199254740991')).health).toEqual({
    status: 'RateLimited',
    checkedAt: 0,
  })
})

const pendingUsage = () => {
  const reading = Deferred.makeUnsafe<{
    signal: AbortSignal
    controller: ReadableStreamDefaultController<Uint8Array>
  }>()

  const backend = backendLayer(({ signal }) => {
    const body = new ReadableStream<Uint8Array>(
      {
        pull: (controller) => {
          Deferred.doneUnsafe(reading, Effect.succeed({ signal, controller }))
        },
      },
      { highWaterMark: 0 },
    )

    return Effect.succeed(new Response(body))
  })

  return { backend, reading: Deferred.await(reading) }
}

test.each([
  ['sign-out', Effect.void, 'SignedOut'],
  ['sign-out and reconnection with a new token', addAccount('acct-fixture'), 'Unavailable'],
] as const)('discards the pending plan and windows after %s', async (_name, reconnect, status) => {
  const { backend, reading } = pendingUsage()

  const report = await execute(
    Effect.gen(function* () {
      const auth = yield* ChatGptAuth

      yield* addAccount('acct-other')

      const pending = yield* Effect.forkChild(probe())
      const { controller } = yield* reading

      yield* auth.signOut(ChatGptAccountId.make('acct-fixture'))

      yield* reconnect

      const usage = { plan_type: 'plus', rate_limit: { primary_window: primary } }

      controller.enqueue(new TextEncoder().encode(JSON.stringify(usage)))

      controller.close()

      return yield* Fiber.join(pending)
    }).pipe(Effect.provide(backend)),
  )

  expect(report).toEqual({ health: { status, checkedAt: 0 }, windows: [] })
})

test('aborts a stalled usage body before returning a timeout report', async () => {
  const { backend, reading } = pendingUsage()

  const observed = await execute(
    Effect.gen(function* () {
      const pending = yield* Effect.forkChild(probe())
      const { signal } = yield* reading

      yield* TestClock.adjust('15 seconds')

      const report = yield* Fiber.join(pending)

      return { report, aborted: signal.aborted }
    }).pipe(Effect.provide(backend)),
  )

  expect(observed).toEqual({
    report: { health: { status: 'Unavailable', checkedAt: 15_000 }, windows: [] },
    aborted: true,
  })
})
