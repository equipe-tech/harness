import type { EnvironmentId } from '@harness/contracts/ids'
import {
  channelHeader,
  ChannelId,
  sequenceHeader,
  workspaceChannel,
} from '@harness/contracts/workspace-channel'
import {
  challengeHeader,
  EnvironmentChallenge,
  environmentPath,
  environmentProof,
  isNodeSessionToken,
  nodeProjectsCapability,
} from '@harness/contracts/workspace-environment'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Data, Effect, Layer, Redacted, Schema } from 'effect'
import { Mac, SecureRandom } from 'effect/crypto'
import { HttpClientRequest, HttpClientResponse } from 'effect/http'
import type { HttpClient } from 'effect/http'

import { workspaceFailure } from './workspace-failure.ts'

export type Bound = {
  readonly _tag: 'Paired'
  readonly expected: EnvironmentId
  readonly origin: string
  readonly token: Redacted.Redacted<string>
}

class SocketUnproven extends Data.TaggedError('SocketUnproven') {}

const encodeChallenge = Schema.encodeSync(EnvironmentChallenge)
const channelId = Schema.is(ChannelId)

const cryptoLayer = Mac.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto))

const mismatch = () => new WorkspaceError({ reason: 'EnvironmentMismatch' })

const authenticate = <A extends { proof: string; handle?: string }>(
  { expected, token }: Bound,
  exchange: (challenge: string) => Effect.Effect<A, WorkspaceError>,
) =>
  Effect.gen(function* () {
    const session = Redacted.value(token)
    const expires = session.split('.')[0] ?? ''
    const nonce = crypto.randomUUID()

    const challenge = yield* Effect.try(() =>
      encodeChallenge({
        expires,
        nonce,
        ...(isNodeSessionToken(session) && { capability: nodeProjectsCapability }),
      }),
    ).pipe(Effect.mapError(mismatch))

    const response = yield* exchange(challenge)
    const message = response.handle ? `${nonce}.${response.handle}` : nonce

    const proof = yield* environmentProof(session, expected, message).pipe(
      Effect.provide(cryptoLayer),
    )

    if (proof !== response.proof) {
      return yield* mismatch()
    }

    return response
  }).pipe(
    Effect.timeout('10 seconds'),
    Effect.mapError(workspaceFailure),
    Effect.mapError((failure) => (failure.reason === 'Unauthorized' ? mismatch() : failure)),
  )

export const verifySocket =
  (target: Bound) => (exchange: (challenge: string) => Effect.Effect<string, WorkspaceError>) =>
    authenticate(target, (challenge) =>
      Effect.map(exchange(challenge), (proof) => ({ proof })),
    ).pipe(
      Effect.asVoid,
      Effect.mapError((failure) =>
        failure.reason === 'Unavailable' ? new SocketUnproven() : failure,
      ),
    )

const exchangeHttp = (client: HttpClient.HttpClient) => (challenge: string) =>
  Effect.gen(function* () {
    const response = yield* client.post(environmentPath, {
      headers: { [challengeHeader]: challenge },
    })

    if (response.status !== 200) {
      return yield* new WorkspaceError({
        reason: response.status === 401 ? 'EnvironmentMismatch' : 'ServerOutdated',
      })
    }

    const handle = response.headers[channelHeader]

    if (!channelId(handle)) {
      return yield* new WorkspaceError({ reason: 'ServerOutdated' })
    }

    return { proof: yield* response.text, handle }
  }).pipe(Effect.mapError(workspaceFailure))

export const verifyHttp = (target: Bound, client: HttpClient.HttpClient) =>
  Effect.gen(function* () {
    const { handle } = yield* authenticate(target, exchangeHttp(client))
    const channel = yield* workspaceChannel(Redacted.value(target.token), target.expected, handle)
    let sequence = 0

    return (request: HttpClientRequest.HttpClientRequest) =>
      Effect.gen(function* () {
        if (request.body._tag !== 'Uint8Array' || sequence === 0xff_ff_ff_ff) {
          return yield* new WorkspaceError({ reason: 'Unavailable' })
        }

        const number = ++sequence
        const message = channel(request.url, number)
        const body = yield* message.sealRequest(request.body.body)

        const response = yield* client.execute(
          HttpClientRequest.post(request.url, {
            headers: { [channelHeader]: handle, [sequenceHeader]: String(number) },
          }).pipe(HttpClientRequest.bodyUint8Array(body, 'application/octet-stream')),
        )

        if (response.status !== 200) {
          return yield* new WorkspaceError({ reason: 'Unavailable' })
        }

        const reply = yield* message.openReply(new Uint8Array(yield* response.arrayBuffer))

        return HttpClientResponse.fromWeb(
          request,
          new Response(Uint8Array.from(reply), {
            headers: { 'content-type': 'application/json' },
          }),
        )
      }).pipe(Effect.mapError(workspaceFailure))
  }).pipe(Effect.mapError(workspaceFailure))
