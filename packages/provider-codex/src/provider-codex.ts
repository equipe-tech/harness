import { ModelProvider, ProviderError } from '@harness/agent-loop/model-provider'
import type { ModelRequest, ProviderEvent } from '@harness/agent-loop/model-provider'
import { Data, Duration, Effect, Layer, Option, Schema, Stream } from 'effect'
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

const authError = (error: { readonly _tag: string; readonly reason: string }) =>
  new ProviderError({
    reason: 'ProviderUnavailable',
    message: `ChatGPT access failed (${error._tag}: ${error.reason}).`,
  })

const accountChanged = () =>
  new ProviderError({
    reason: 'AccountChanged',
    message:
      'The ChatGPT account changed during the run. Submit new input to continue with the current account.',
  })

const recoveryError = (error: Parameters<typeof authError>[0]) =>
  error._tag === 'RefreshFailed' && error.reason === 'AccountChanged'
    ? accountChanged()
    : authError(error)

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

    if (response.status === 401) {
      return yield* new Unauthorized({ response })
    }

    if (response.status !== 200) {
      return yield* rejectResponse(response)
    }

    return responsesStream(response, body.model)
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
                    Effect.mapError(recoveryError),
                    Effect.filterOrFail(
                      (renewed) => renewed.accountId === access.accountId,
                      accountChanged,
                    ),
                    Effect.flatMap((renewed) => send(wire, renewed)),
                    Effect.catchTag('Unauthorized', ({ response }) => rejectResponse(response)),
                  ),
                ),
              ),
            )

            return accountBinding(request, access).pipe(Stream.concat(response))
          },
        ).pipe(Effect.mapError(recoveryError)),
      ),
  })
})

export const codexLayer = Layer.effect(ModelProvider, makeProvider)

export const codexLayerBun = codexLayer.pipe(
  Layer.provide([ChatGptAuth.layerBun, FetchHttpClient.layer]),
)
