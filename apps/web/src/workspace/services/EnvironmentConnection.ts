import type { EnvironmentId } from '@harness/contracts/ids'
import {
  challengeHeader,
  EnvironmentChallenge,
  environmentPath,
  environmentProof,
} from '@harness/contracts/workspace-environment'
import {
  WorkspaceError,
  workspaceRpcPath,
  workspaceSocketPath,
  workspaceUploadPath,
} from '@harness/contracts/workspace-rpc'
import { Deferred, Duration, Effect, Exit, Layer, Redacted, Schema, Scope, Stream } from 'effect'
import { Mac, SecureRandom } from 'effect/crypto'
import { FetchHttpClient, HttpClient, HttpClientError, HttpClientRequest } from 'effect/http'
import { Socket } from 'effect/socket'

import { openedSocketLayer } from './opened-socket.ts'
import { workspaceRecoveryReports } from './workspace-recovery.ts'
import { workspaceFailure, workspaceSocketProtocol, workspaceWatches } from './WorkspaceClient.ts'

type Bound = {
  readonly _tag: 'Paired'
  readonly expected: EnvironmentId
  readonly origin: string
  readonly token: Redacted.Redacted<string>
}

type Target =
  | Bound
  | {
      readonly _tag: 'Local'
      readonly token: Redacted.Redacted<string> | undefined
    }

const encodeChallenge = Schema.encodeSync(EnvironmentChallenge)

const cryptoLayer = Mac.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto))

const requestProof = (client: HttpClient.HttpClient) => (challenge: string) =>
  Effect.gen(function* () {
    const response = yield* client.post(environmentPath, {
      headers: { [challengeHeader]: challenge },
    })

    if (response.status !== 200) {
      return yield* new WorkspaceError({
        reason: response.status === 401 ? 'Unauthorized' : 'ServerOutdated',
      })
    }

    return yield* response.text
  }).pipe(Effect.mapError(workspaceFailure))

const verify =
  ({ expected, token }: Bound) =>
  (exchange: (challenge: string) => Effect.Effect<string, WorkspaceError>) =>
    Effect.gen(function* () {
      const session = Redacted.value(token)
      const expires = session.split('.')[0] ?? ''
      const nonce = crypto.randomUUID()

      const challenge = yield* Effect.try(() => encodeChallenge({ expires, nonce })).pipe(
        Effect.mapError(() => new WorkspaceError({ reason: 'Unauthorized' })),
      )

      const response = yield* exchange(challenge)

      const proof = yield* environmentProof(session, expected, nonce).pipe(
        Effect.provide(cryptoLayer),
      )

      if (proof !== response) {
        return yield* new WorkspaceError({ reason: 'Unauthorized' })
      }
    }).pipe(Effect.timeout('10 seconds'), Effect.mapError(workspaceFailure))

const connectionLifetime = Effect.fnUntraced(function* (
  identify: Effect.Effect<void, WorkspaceError>,
  lock: () => void,
) {
  const owner = yield* Effect.scope

  const next = Effect.gen(function* () {
    const scope = yield* Scope.fork(owner)
    const end = yield* Deferred.make<never, WorkspaceError>()

    const confirm = yield* identify.pipe(
      Effect.raceFirst(Deferred.await(end)),
      Effect.tapError(({ reason }) =>
        reason === 'Unauthorized' && !Deferred.isDoneUnsafe(end) ? Effect.sync(lock) : Effect.void,
      ),
      Effect.cachedWithTTL((exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero)),
    )

    return { scope, end, confirm }
  })

  let generation = yield* next
  let closed = false

  const retire = (current: typeof generation) =>
    Effect.gen(function* () {
      if (closed || current !== generation) {
        return
      }

      generation = yield* next

      yield* Deferred.fail(current.end, new WorkspaceError({ reason: 'Unavailable' }))

      yield* Scope.close(current.scope, Exit.void)
    }).pipe(Effect.uninterruptible)

  yield* Effect.addFinalizer(() =>
    Effect.suspend(() => {
      closed = true

      return Deferred.interrupt(generation.end)
    }),
  )

  const enter = Effect.gen(function* () {
    const current = generation

    if (closed) {
      return yield* Effect.interrupt
    }

    yield* current.confirm

    if (closed || current !== generation) {
      return yield* new WorkspaceError({ reason: 'Unavailable' })
    }

    return current
  })

  const guard = <A>(stream: Stream.Stream<A, WorkspaceError>) =>
    Stream.unwrap(
      Effect.gen(function* () {
        if (closed) {
          return yield* Effect.interrupt
        }

        const current = generation
        const lease = yield* Effect.acquireRelease(Scope.fork(current.scope), Scope.close)
        const pull = yield* Scope.provide(Stream.toPull(stream), lease)

        return Stream.fromPull(Effect.succeed(pull)).pipe(
          Stream.tapError(({ reason }) =>
            reason === 'Unavailable' ? retire(current) : Effect.void,
          ),
          Stream.interruptWhen(Deferred.await(current.end)),
        )
      }),
    )

  return { enter, retire, guard }
})

const refused = (request: HttpClientRequest.HttpClientRequest) =>
  new HttpClientError.HttpClientError({
    reason: new HttpClientError.TransportError({
      request,
      description: 'Workspace connection unavailable',
    }),
  })

const commands = (
  client: HttpClient.HttpClient,
  token: Redacted.Redacted<string> | undefined,
  lock: () => void,
  lifetime: Effect.Success<ReturnType<typeof connectionLifetime>>,
) =>
  HttpClient.makeWith(
    (input: Effect.Effect<HttpClientRequest.HttpClientRequest>) =>
      Effect.gen(function* () {
        const request = yield* input

        if (request.url !== workspaceRpcPath && request.url !== workspaceUploadPath) {
          return yield* refused(request)
        }

        const current = yield* lifetime.enter.pipe(Effect.mapError(() => refused(request)))
        const authorized = token ? HttpClientRequest.bearerToken(request, token) : request

        return yield* client.execute(authorized).pipe(
          Effect.tap((reply) =>
            reply.status === 401 ? Effect.sync(lock) : Effect.asVoid(reply.arrayBuffer),
          ),
          Effect.tapError(() => lifetime.retire(current)),
          Effect.raceFirst(
            Deferred.await(current.end).pipe(Effect.mapError(() => refused(request))),
          ),
        )
      }),
    Effect.succeed,
  )

export const workspaceConnection = (target: Target, lock: () => void) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const origin =
        target._tag === 'Local' ? globalThis.location.origin : new URL(target.origin).origin

      const token = target.token
      const url = new URL(workspaceSocketPath, origin)

      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'

      const transport = (yield* HttpClient.HttpClient).pipe(
        HttpClient.mapRequest(HttpClientRequest.prependUrl(origin)),
        HttpClient.mapRequest(HttpClientRequest.setHeader('origin', origin)),
        HttpClient.transformResponse(
          Effect.provideService(FetchHttpClient.RequestInit, {
            redirect: 'error',
            credentials: 'omit',
            referrerPolicy: 'origin',
          }),
        ),
      )

      const authenticate = target._tag === 'Local' ? undefined : verify(target)
      const identify = authenticate?.(requestProof(transport)) ?? Effect.void
      const lifetime = yield* connectionLifetime(identify, lock)
      const constructor = yield* Socket.WebSocketConstructor

      const socket = workspaceSocketProtocol.pipe(
        Layer.provide(
          openedSocketLayer(url.href).pipe(
            Layer.provide(Layer.succeed(Socket.WebSocketConstructor, constructor)),
          ),
        ),
      )

      const http = Layer.succeed(HttpClient.HttpClient, commands(transport, token, lock, lifetime))

      return Layer.mergeAll(
        http,
        workspaceRecoveryReports(token).pipe(Layer.provide(http)),
        workspaceWatches(socket, {
          token: () => token,
          lock,
          guard: lifetime.guard,
          ...(authenticate && { verify: authenticate }),
        }),
      )
    }),
  )
