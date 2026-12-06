import { ModelProvider, ProviderError } from '@harness/agent-loop/model-provider'
import type { ModelRequest, ProviderEvent } from '@harness/agent-loop/model-provider'
import { Clock, Data, Duration, Effect, Layer, Option, Schema, Stream } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import type { HttpClientResponse } from 'effect/http'

import { ChatGptAuth } from './chatgpt-auth.ts'
import type { ChatGptAccess } from './chatgpt-auth.ts'
import { codexModels } from './codex-models.ts'
import { ChatGptAccountId } from './credential-store.ts'
import { ErrorBody, responsesFailure } from './responses-errors.ts'
import { responsesRequest } from './responses-request.ts'
import { responsesStream } from './responses-stream.ts'

const endpoint = 'https://chatgpt.com/backend-api/codex/responses'
const httpDeadline = '30 seconds'

class Unauthorized extends Data.TaggedError('Unauthorized')<{
  readonly response: HttpClientResponse.HttpClientResponse
}> {}

const accountChanged = () =>
  new ProviderError({
    reason: 'AccountChanged',
    message:
      'The ChatGPT account changed during the run. Submit new input to continue with the current account.',
  })

const authError = (error: Effect.Error<typeof ChatGptAuth.Service.credential>) =>
  error._tag === 'RefreshFailed' && error.reason === 'AccountChanged'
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

  const { reason, message } = responsesFailure(status, error?.code, error?.type)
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
    const resetAfter = headerNumber(headers[`${prefix}reset-after-seconds`])

    return Number.isSafeInteger(window) &&
      window > 0 &&
      used >= 0 &&
      used <= 100 &&
      Number.isSafeInteger(resetsAt) &&
      resetsAt > 0 &&
      Number.isSafeInteger(resetAfter) &&
      resetAfter >= 0
      ? [
          {
            _tag: 'QuotaObserved',
            observation: {
              provider: 'Codex',
              account,
              window,
              usedPercent: Math.round(used),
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
  ) {
    const { key, body } = request

    const response = yield* HttpClientRequest.post(endpoint).pipe(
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
      client.execute,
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
          ? responsesStream(response, body.model)
          : Stream.fromEffect(rejectResponse(response))

    return Stream.concat(quota, output)
  })

  return ModelProvider.of({
    models: codexModels,
    stream: (request) =>
      Stream.unwrap(
        Effect.map(
          Option.match(request.account, {
            onNone: () => auth.credential,
            onSome: (account) => auth.accountCredential(ChatGptAccountId.make(account)),
          }),
          (access) => {
            const wire = responsesRequest(request)

            const response = Stream.unwrap(send(wire, access)).pipe(
              Stream.catchTag('Unauthorized', () =>
                Stream.unwrap(
                  auth.refreshRejectedAccess(access).pipe(
                    Effect.mapError(authError),
                    Effect.filterOrFail(
                      (renewed) => renewed.accountId === access.accountId,
                      accountChanged,
                    ),
                    Effect.flatMap((renewed) => send(wire, renewed)),
                  ),
                ).pipe(
                  Stream.catchTag('Unauthorized', ({ response }) =>
                    Stream.fromEffect(rejectResponse(response)),
                  ),
                ),
              ),
            )

            return accountBinding(request, access).pipe(Stream.concat(response))
          },
        ).pipe(Effect.mapError(authError)),
      ),
  })
})

export const codexLayer = Layer.effect(ModelProvider, makeProvider)

export const codexLayerBun = codexLayer.pipe(
  Layer.provide([ChatGptAuth.layerBun, FetchHttpClient.layer]),
)
