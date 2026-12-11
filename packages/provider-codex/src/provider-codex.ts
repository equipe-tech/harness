import {
  hasRequestImages,
  ModelProvider,
  ProviderError,
  readRequestImages,
} from '@harness/agent-loop/model-provider'
import type {
  ModelRequest,
  ProviderAccountControl,
  ProviderEvent,
} from '@harness/agent-loop/model-provider'
import { roundQuotaPercent } from '@harness/contracts/provider-quota'
import { Clock, Data, Duration, Effect, Layer, Option, Redacted, Schema, Stream } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import type { HttpClientResponse } from 'effect/http'

import type { SignedOut, SignInFailed } from './chatgpt-auth-error.ts'
import { ChatGptAuth } from './chatgpt-auth.ts'
import type { ChatGptAccess } from './chatgpt-auth.ts'
import { codexModels } from './codex-models.ts'
import { ChatGptAccountId } from './credential-store.ts'
import type { StoreUnavailable } from './credential-store.ts'
import { ErrorBody, responsesFailure, responsesHttpFailure } from './responses-errors.ts'
import { responsesRequest } from './responses-request.ts'
import { responsesStream } from './responses-stream.ts'

const endpoint = 'https://chatgpt.com/backend-api/codex/responses'
const httpDeadline = '30 seconds'

class Unauthorized extends Data.TaggedError('Unauthorized')<{
  readonly response: HttpClientResponse.HttpClientResponse
}> {}

const accountError = (error: SignInFailed | SignedOut | StoreUnavailable) =>
  new ProviderError({
    reason: error._tag === 'SignedOut' ? 'SignedOut' : 'ProviderUnavailable',
    message:
      error._tag === 'SignInFailed'
        ? `Could not sign in to ChatGPT (${error.reason}).`
        : `Could not change the ChatGPT accounts (${error.reason}).`,
  })

const accountChanged = () =>
  new ProviderError({
    reason: 'AccountChanged',
    message:
      'The ChatGPT account of this run is no longer signed in. Submit new input to continue with another account.',
  })

const authError =
  (bound: boolean) => (error: Effect.Error<typeof ChatGptAuth.Service.credential>) =>
    (error._tag === 'RefreshFailed' && error.reason === 'AccountChanged') ||
    (bound && error._tag === 'SignedOut' && error.reason === 'NoCredential')
      ? accountChanged()
      : new ProviderError({
          reason: error._tag === 'SignedOut' ? 'SignedOut' : 'ProviderUnavailable',
          message: `ChatGPT access failed (${error._tag}: ${error.reason}).`,
        })

const accountBinding = (
  request: ModelRequest,
  access: ChatGptAccess,
): Stream.Stream<ProviderEvent, ProviderError> =>
  Option.match(request.account, {
    onNone: () => Stream.make({ _tag: 'AccountBound', account: access.accountId }),
    onSome: (account) =>
      account === access.accountId ? Stream.empty : Stream.fail(accountChanged()),
  })

const rejectResponse = Effect.fnUntraced(function* (
  response: HttpClientResponse.HttpClientResponse,
  hasImages: boolean,
) {
  const { status } = response

  const body = yield* response.json.pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(ErrorBody)),
    Effect.timeout(httpDeadline),
    Effect.option,
  )

  const error = Option.getOrUndefined(body)?.error

  if (status === 401) {
    return yield* responsesFailure(status, error?.code)
  }

  const { reason, message } = responsesHttpFailure(status, error, hasImages)
  const seconds = response.headers['retry-after']

  return yield* seconds !== undefined && /^\d+$/.test(seconds)
    ? new ProviderError({ reason, message, retryAfter: Duration.seconds(Number(seconds)) })
    : new ProviderError({ reason, message })
})

const headerNumber = (value: string | undefined) =>
  value !== undefined && /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : Number.NaN

const quotaEvents = (
  { headers }: HttpClientResponse.HttpClientResponse,
  account: string,
  observedAt: number,
): ReadonlyArray<ProviderEvent> =>
  ['primary', 'secondary'].flatMap((slot) => {
    const prefix = `x-codex-${slot}-`
    const window = headerNumber(headers[`${prefix}window-minutes`])
    const used = headerNumber(headers[`${prefix}used-percent`])
    const resetsAt = headerNumber(headers[`${prefix}reset-at`]) * 1000

    return Number.isSafeInteger(window) &&
      window > 0 &&
      used >= 0 &&
      used <= 100 &&
      Number.isSafeInteger(resetsAt) &&
      resetsAt > 0
      ? [
          {
            _tag: 'QuotaObserved',
            observation: {
              provider: 'Codex',
              account,
              window,
              usedPercent: roundQuotaPercent(used),
              resetsAt,
              observedAt,
            },
          },
        ]
      : []
  })

const makeProvider = Effect.gen(function* () {
  const auth = yield* ChatGptAuth
  const client = HttpClient.withScope(yield* HttpClient.HttpClient)

  const send = Effect.fnUntraced(function* (
    request: ReturnType<typeof responsesRequest>,
    access: ChatGptAccess,
    hasImages: boolean,
  ) {
    const { key, body } = request

    const post = HttpClientRequest.post(endpoint).pipe(
      HttpClientRequest.bearerToken(access.accessToken),
      HttpClientRequest.setHeaders({
        'chatgpt-account-id': access.accountId,
        'openai-beta': 'responses=experimental',
        accept: 'text/event-stream',
        originator: 'harness',
        'user-agent': 'harness',
        'session-id': key,
        'x-client-request-id': key,
      }),
      HttpClientRequest.bodyJsonUnsafe(body),
    )

    const startedAt = yield* Clock.monotonicTimeNanos

    const response = yield* client.execute(post).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: 'error' }),
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.timeout(httpDeadline),
      Effect.mapError(
        (error) =>
          new ProviderError({
            reason: 'TransportFailed',
            message:
              error._tag === 'TimeoutError'
                ? 'ChatGPT Responses sent no headers within 30 seconds.'
                : 'Could not reach ChatGPT Responses.',
          }),
      ),
    )

    const observedAt = yield* Clock.currentTimeMillis
    const quota = Stream.fromIterable(quotaEvents(response, access.accountId, observedAt))

    const output: Stream.Stream<ProviderEvent, ProviderError | Unauthorized> =
      response.status === 401
        ? Stream.fail(new Unauthorized({ response }))
        : response.status === 200
          ? responsesStream(response, body.model, hasImages, startedAt)
          : Stream.fromEffect(rejectResponse(response, hasImages))

    return Stream.concat(quota, output)
  })

  const accountControl: ProviderAccountControl = {
    provider: 'Codex',
    signIn: (onPrompt) =>
      auth
        .signIn({
          method: 'Browser',
          onPrompt: (prompt) =>
            onPrompt(
              prompt._tag === 'Browser'
                ? { url: prompt.url }
                : { url: prompt.url, code: Redacted.value(prompt.userCode) },
            ),
        })
        .pipe(
          Effect.map(({ accountId, email }) => ({
            provider: 'Codex' as const,
            id: accountId,
            label: email ?? accountId,
          })),
          Effect.mapError(accountError),
        ),
    setDefault: (account) =>
      auth.setDefault(ChatGptAccountId.make(account)).pipe(Effect.mapError(accountError)),
    signOut: (account) =>
      auth.signOut(ChatGptAccountId.make(account)).pipe(Effect.mapError(accountError)),
  }

  return ModelProvider.of({
    models: codexModels,
    accountControls: [accountControl],
    accounts: () =>
      auth.accounts.pipe(
        Effect.map((accounts) =>
          accounts.map(({ accountId, email }) => ({
            provider: 'Codex' as const,
            id: accountId,
            label: email ?? accountId,
          })),
        ),
        Effect.mapError(
          (error) =>
            new ProviderError({
              reason: 'ProviderUnavailable',
              message: `Could not read the ChatGPT accounts (${error.reason}).`,
            }),
        ),
      ),
    stream: (request) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const images = yield* readRequestImages(request)

          const bound = Option.isSome(request.account)

          const access = yield* Option.match(request.account, {
            onNone: () => auth.credential,
            onSome: (account) => auth.accountCredential(ChatGptAccountId.make(account)),
          }).pipe(Effect.mapError(authError(bound)))

          const wire = responsesRequest(request, images)
          const hasImages = hasRequestImages(request.messages)

          const response = Stream.unwrap(send(wire, access, hasImages)).pipe(
            Stream.catchTag('Unauthorized', () =>
              Stream.unwrap(
                auth.refreshRejectedAccess(access).pipe(
                  Effect.mapError(authError(true)),
                  Effect.filterOrFail(
                    (renewed) => renewed.accountId === access.accountId,
                    accountChanged,
                  ),
                  Effect.flatMap((renewed) => send(wire, renewed, hasImages)),
                ),
              ).pipe(
                Stream.catchTag('Unauthorized', ({ response }) =>
                  Stream.fromEffect(rejectResponse(response, hasImages)),
                ),
              ),
            ),
          )

          return accountBinding(request, access).pipe(Stream.concat(response))
        }),
      ),
  })
})

export const codexLayer = Layer.effect(ModelProvider, makeProvider)

export const codexLayerBun = codexLayer.pipe(
  Layer.provide([ChatGptAuth.layerBun, FetchHttpClient.layer]),
)
