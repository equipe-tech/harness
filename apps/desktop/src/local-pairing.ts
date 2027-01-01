import { LocalSessionToken, WorkspaceEnvironment } from '@harness/contracts/workspace-environment'
import { Effect, Redacted, Schema } from 'effect'
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from 'effect/http'
import type { Session } from 'electron'

import { verifyHttp } from '../../web/src/workspace/services/EnvironmentProof.ts'

const decode = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      session: Schema.RedactedFromValue(LocalSessionToken),
      workspace: Schema.NonEmptyString,
      environment: WorkspaceEnvironment,
    }),
  ),
)

const pinned = (origin: string, session: Pick<Session, 'fetch'>) =>
  HttpClient.make((request, url, signal) =>
    Effect.tryPromise({
      try: () =>
        session.fetch(url.href, {
          method: request.method,
          headers: { ...request.headers, origin },
          credentials: 'omit',
          redirect: 'error',
          signal,
        }),
      catch: () =>
        new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({ request }),
        }),
    }).pipe(Effect.map((response) => HttpClientResponse.fromWeb(request, response))),
  ).pipe(HttpClient.mapRequest(HttpClientRequest.prependUrl(origin)))

export const verifyLocalPairing = Effect.fnUntraced(function* (
  origin: string,
  session: Pick<Session, 'fetch'>,
  saved: string | null,
) {
  const { session: token, environment } = yield* decode(saved)

  yield* verifyHttp(
    { _tag: 'Paired', origin, expected: environment.id, token },
    pinned(origin, session),
  )

  return {
    saved: Redacted.make(saved),
    expires: Number(Redacted.value(token).split('.', 1)[0]),
  }
})
