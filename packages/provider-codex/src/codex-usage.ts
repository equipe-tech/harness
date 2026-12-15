import type { ProviderAccount } from '@harness/agent-loop/model-provider'
import type { AccountHealth, ProviderProbe } from '@harness/contracts/provider-account'
import { roundQuotaPercent } from '@harness/contracts/provider-quota'
import type { Quota } from '@harness/contracts/provider-quota'
import { Clock, Duration, Effect, Equal, Option, Result, Schema } from 'effect'
import type { Scope } from 'effect'
import { Headers, HttpClientRequest, HttpClientResponse } from 'effect/http'
import type { HttpClient, HttpClientError } from 'effect/http'

import type { ChatGptAuth } from './chatgpt-auth.ts'
import { ChatGptAccountId } from './credential-store.ts'

const endpoint = 'https://chatgpt.com/backend-api/wham/usage'

export const codexQuota = (
  minutes: number,
  percent: number,
  resetSeconds: number,
  observedAt: number,
): Quota | undefined => {
  const resetsAt = resetSeconds * 1000

  return Number.isSafeInteger(minutes) &&
    minutes > 0 &&
    percent >= 0 &&
    percent <= 100 &&
    Number.isSafeInteger(resetsAt) &&
    resetsAt > 0
    ? { window: minutes, usedPercent: roundQuotaPercent(percent), resetsAt, observedAt }
    : undefined
}

const decodeWindow = Schema.decodeUnknownOption(
  Schema.Struct({
    used_percent: Schema.Finite,
    reset_at: Schema.Int,
    limit_window_seconds: Schema.Int,
  }),
)

const readUsage = HttpClientResponse.schemaBodyJson(
  Schema.Struct({
    account_id: Schema.optionalKey(Schema.NonEmptyString),
    plan_type: Schema.optionalKey(Schema.Unknown),
    rate_limit: Schema.Struct({
      primary_window: Schema.optionalKey(Schema.Unknown),
      secondary_window: Schema.optionalKey(Schema.Unknown),
    }),
  }),
)

const isPlan = Schema.is(
  Schema.Literals([
    'free',
    'go',
    'plus',
    'pro',
    'prolite',
    'team',
    'business',
    'enterprise',
    'edu',
  ]),
)

const retryTime = (header: string | undefined, now: number) => {
  if (!header) {
    return undefined
  }

  const retry = Headers.parseRetryAfter(header)

  if (Result.isFailure(retry)) {
    return undefined
  }

  const at = now + Duration.toMillis(Headers.retryAfterDelay(retry.success, now))

  return Number.isSafeInteger(at) && at <= 8.64e15 ? at : undefined
}

const failed = (
  status: AccountHealth['status'],
  retryAfter?: string,
): Effect.Effect<ProviderProbe> =>
  Effect.map(Clock.currentTimeMillis, (checkedAt) => {
    const retryAt = retryTime(retryAfter, checkedAt)

    return {
      windows: [],
      health: { status, checkedAt, ...(retryAt !== undefined && { retryAt }) },
    }
  })

const rejected = ({ status, headers }: HttpClientResponse.HttpClientResponse) => {
  switch (status) {
    case 403:
    case 404:
      return failed('Unsupported')
    case 429:
      return failed('RateLimited', headers['retry-after'])
    default:
      return failed('Unavailable')
  }
}

const confirmedSingleWindow = (first: Quota, secondary: unknown) =>
  secondary === null && typeof first.window === 'number' && first.resetsAt > first.observedAt
    ? { soleWindowMinutes: first.window }
    : {}

export const probeUsage = Effect.fnUntraced(
  function* (
    auth: ChatGptAuth['Service'],
    client: HttpClient.HttpClient.With<HttpClientError.HttpClientError, Scope.Scope>,
    account: ProviderAccount,
  ) {
    if (account.provider !== 'Codex') {
      return yield* failed('Unsupported')
    }

    const id = yield* Schema.decodeEffect(ChatGptAccountId)(account.id)
    const access = yield* auth.accountCredential(id, 'ReadOnly')

    if (access.accountId !== id) {
      return yield* failed('SignedOut')
    }

    const request = HttpClientRequest.get(endpoint).pipe(
      HttpClientRequest.bearerToken(access.accessToken),
      HttpClientRequest.setHeaders({
        'chatgpt-account-id': id,
        accept: 'application/json',
        originator: 'harness',
        'user-agent': 'harness',
      }),
    )

    const response = yield* client.execute(request)

    if (response.status !== 200) {
      return yield* rejected(response)
    }

    const usage = yield* readUsage(response)

    if (usage.account_id !== undefined && usage.account_id !== id) {
      return yield* failed('Unavailable')
    }

    const checkedAt = yield* Clock.currentTimeMillis
    const { primary_window, secondary_window } = usage.rate_limit

    const windows = [primary_window, secondary_window].flatMap((row) => {
      const value = Option.getOrUndefined(decodeWindow(row))

      if (!value) {
        return []
      }

      const quota = codexQuota(
        value.limit_window_seconds / 60,
        value.used_percent,
        value.reset_at,
        checkedAt,
      )

      return quota ? [quota] : []
    })

    const first = windows[0]

    if (!first) {
      return yield* failed('Unavailable')
    }

    const current = yield* auth.accountCredential(id, 'ReadOnly')

    if (!Equal.equals(current, access)) {
      return yield* failed('Unavailable')
    }

    return {
      windows,
      health: {
        status: 'Ready',
        checkedAt,
        ...confirmedSingleWindow(first, secondary_window),
        ...(isPlan(usage.plan_type) && { plan: usage.plan_type }),
      },
    } satisfies ProviderProbe
  },
  (effect) =>
    effect.pipe(
      Effect.scoped,
      Effect.timeout('15 seconds'),
      Effect.catch((error) => failed(error._tag === 'SignedOut' ? 'SignedOut' : 'Unavailable')),
    ),
)
