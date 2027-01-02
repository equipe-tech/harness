import type { EnvironmentId } from '@harness/contracts/ids'
import {
  channelHeader,
  sequenceHeader,
  workspaceChannel,
} from '@harness/contracts/workspace-channel'
import { challengeHeader, environmentProof } from '@harness/contracts/workspace-environment'
import { workspaceRpcPath, workspaceUploadPath } from '@harness/contracts/workspace-rpc'
import { Cache, Clock, Effect, Option, Redacted, Schema } from 'effect'
import type { Mac } from 'effect/crypto'
import { HttpServerRequest, HttpServerResponse } from 'effect/http'

import { challengedSession, sessionCrypto } from './browser-session.ts'

const refused = HttpServerResponse.empty({ status: 401 })

const sequenceOf = Schema.decodeUnknownOption(
  Schema.NumberFromString.check(
    Schema.isInt(),
    Schema.isBetween({ minimum: 1, maximum: 0xff_ff_ff_ff }),
  ),
)

const acceptSequence = () => {
  const seen = new Uint32Array(1024)
  let highest = 0

  return (sequence: number) => {
    const slot = sequence % seen.length

    if (sequence <= highest - seen.length || seen[slot] === sequence) {
      return false
    }

    highest = Math.max(sequence, highest)

    seen[slot] = sequence

    return true
  }
}

const makeChannel = Effect.fnUntraced(function* (
  session: string,
  id: EnvironmentId,
  handle: string,
) {
  const message = yield* workspaceChannel(session, id, handle)

  return { message, session: Redacted.make(session), accept: acceptSequence() }
})

type Channel = Effect.Success<ReturnType<typeof makeChannel>>

const open = Effect.fnUntraced(function* (
  store: Cache.Cache<string, Channel | undefined>,
  incoming: HttpServerRequest.HttpServerRequest,
  url: URL,
) {
  const { pathname } = url
  const handle = incoming.headers[channelHeader]
  const sequence = Option.getOrUndefined(sequenceOf(incoming.headers[sequenceHeader]))

  if (!handle || !sequence || (pathname !== workspaceRpcPath && pathname !== workspaceUploadPath)) {
    return
  }

  const channel = yield* Cache.getOption(store, handle).pipe(Effect.map(Option.getOrUndefined))

  if (!channel) {
    return
  }

  const message = channel.message(pathname, sequence)
  const bytes = yield* message.openRequest(new Uint8Array(yield* incoming.arrayBuffer))

  if (!channel.accept(sequence)) {
    return
  }

  const request = HttpServerRequest.fromWeb(
    new Request(url.href, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${Redacted.value(channel.session)}`,
        'content-type': 'application/json',
      },
      body: Uint8Array.from(bytes),
    }),
  )

  const seal = (reply: HttpServerResponse.HttpServerResponse) =>
    Effect.gen(function* () {
      if (reply.status !== 200 || reply.body._tag !== 'Uint8Array') {
        return refused
      }

      return HttpServerResponse.uint8Array(yield* message.sealReply(reply.body.body))
    }).pipe(Effect.catchTag('CryptoError', () => Effect.succeed(refused)))

  return { request, seal }
})

export const environmentHttp = Effect.fnUntraced(function* (key: Mac.Key, id?: EnvironmentId) {
  const store = yield* Cache.make<string, Channel | undefined>({
    capacity: 256,
    lookup: () => Effect.succeed(undefined),
  })

  const prove = (challenge: string | undefined, handle?: string) =>
    Effect.gen(function* () {
      if (!id) {
        return
      }

      const binding = yield* challengedSession(key, id, challenge, yield* Clock.currentTimeMillis)

      if (!binding) {
        return
      }

      const { session, nonce } = binding

      if (handle) {
        yield* Cache.set(store, handle, yield* makeChannel(session, id, handle))
      }

      return yield* environmentProof(session, id, handle ? `${nonce}.${handle}` : nonce)
    }).pipe(Effect.provide(sessionCrypto), Effect.orDie)

  const identify = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const handle = crypto.randomUUID()
    const proof = yield* prove(request.headers[challengeHeader], handle)

    return proof
      ? HttpServerResponse.text(proof, { headers: { [channelHeader]: handle } })
      : refused
  })

  const dispatch = <E, R>(
    handler: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
    url: URL,
  ) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest
      const route = yield* open(store, request, url).pipe(Effect.orElseSucceed(() => undefined))

      if (!route) {
        return refused
      }

      const response = yield* Effect.provideService(
        handler,
        HttpServerRequest.HttpServerRequest,
        route.request,
      )

      return yield* route.seal(response)
    })

  return { identify, prove, dispatch }
})
