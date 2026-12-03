import { ModelProvider, ProviderError } from '@harness/agent-loop/model-provider'
import { Data, Effect, Layer, Option, Schema, Stream } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import type { HttpClientResponse } from 'effect/http'

import { ChatGptAuth } from './chatgpt-auth.ts'
import type { ChatGptAccess } from './chatgpt-auth.ts'
import { codexModels } from './codex-models.ts'
import { ErrorBody, responsesFailure } from './responses-errors.ts'
import { responsesRequest } from './responses-request.ts'
import { responsesStream } from './responses-stream.ts'

const endpoint = 'https://chatgpt.com/backend-api/codex/responses'
const httpDeadline = '30 seconds'

class Unauthorized extends Data.TaggedError('Unauthorized') {}

const authError = (error: { readonly _tag: string; readonly reason: string }) =>
  new ProviderError({
    reason: 'ProviderUnavailable',
    message: `ChatGPT access failed (${error._tag}: ${error.reason}).`,
  })

const rejectResponse = Effect.fnUntraced(function* (
  response: HttpClientResponse.HttpClientResponse,
) {
  const { status } = response

  if (status === 401) {
    return yield* new Unauthorized()
  }

  const body = yield* response.json.pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(ErrorBody)),
    Effect.timeout(httpDeadline),
    Effect.option,
  )

  const code = Option.map(body, ({ error }) => error.code ?? error.type)

  return yield* responsesFailure(status, Option.getOrUndefined(code))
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

    if (response.status !== 200) {
      return yield* rejectResponse(response)
    }

    return responsesStream(response, body.model)
  })

  return ModelProvider.of({
    models: codexModels,
    stream: (request) =>
      Stream.unwrap(
        Effect.map(auth.credential, (access) => {
          const wire = responsesRequest(request)

          return Stream.unwrap(send(wire, access)).pipe(
            Stream.catchTag('Unauthorized', () =>
              Stream.unwrap(
                auth.refreshRejectedAccess(access).pipe(
                  Effect.mapError(authError),
                  Effect.filterOrFail(
                    (renewed) => renewed.accountId === access.accountId,
                    () =>
                      new ProviderError({
                        reason: 'ProviderUnavailable',
                        message: 'The ChatGPT account changed before the request could be retried.',
                      }),
                  ),
                  Effect.flatMap((renewed) => send(wire, renewed)),
                  Effect.catchTag('Unauthorized', () => Effect.fail(responsesFailure(401))),
                ),
              ),
            ),
          )
        }).pipe(Effect.mapError(authError)),
      ),
  })
})

export const codexLayer = Layer.effect(ModelProvider, makeProvider)

export const codexLayerBun = codexLayer.pipe(
  Layer.provide([ChatGptAuth.layerBun, FetchHttpClient.layer]),
)
