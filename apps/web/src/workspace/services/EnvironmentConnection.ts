import {
  WorkspaceError,
  workspaceRpcPath,
  workspaceSocketPath,
  workspaceUploadPath,
} from '@harness/contracts/workspace-rpc'
import type { Redacted } from 'effect'
import { Context, Deferred, Duration, Effect, Exit, Layer, Predicate, Scope, Stream } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientError, HttpClientRequest } from 'effect/http'
import { Socket } from 'effect/socket'

import { verifyHttp, verifySocket } from './EnvironmentProof.ts'
import type { Bound } from './EnvironmentProof.ts'
import { openedSocketLayer } from './opened-socket.ts'
import { workspaceRecoveryReports } from './workspace-recovery.ts'
import { workspaceSocketProtocol, workspaceWatches } from './WorkspaceClient.ts'

type Target =
  | Bound
  | {
      readonly _tag: 'Local'
      readonly token: Redacted.Redacted<string> | undefined
    }

type Exchange = Effect.Success<ReturnType<typeof verifyHttp>>

export class WorkspaceTransport extends Context.Service<
  WorkspaceTransport,
  {
    readonly confirm: Effect.Effect<void, WorkspaceError>
    readonly disconnect: Effect.Effect<void>
  }
>()('web/WorkspaceTransport') {}

const connectionLifetime = Effect.fnUntraced(function* (
  identify: Effect.Effect<Exchange | undefined, WorkspaceError>,
) {
  const owner = yield* Effect.scope

  const stopped = yield* Deferred.make<never>()

  const next = Effect.gen(function* () {
    const end = yield* Deferred.make<never, WorkspaceError>()

    let proven: Exchange | undefined

    const [confirm, forget] = yield* identify.pipe(
      Effect.raceFirst(Deferred.await(end)),
      Effect.tap((exchange) =>
        Effect.sync(() => {
          proven = exchange
        }),
      ),
      Effect.cachedInvalidateWithTTL((exit) =>
        Exit.isSuccess(exit) ? Duration.infinity : Duration.zero,
      ),
    )

    const doubt = (known: Exchange | undefined) =>
      Effect.suspend(() => {
        if (known === undefined || known !== proven) {
          return Effect.void
        }

        proven = undefined

        return forget
      })

    return { end, confirm, doubt, proven: () => proven }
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
    }).pipe(Effect.uninterruptible)

  const failed = (current: typeof generation, dispatch: Exchange | undefined) =>
    Effect.suspend(() => (current.proven() === dispatch ? retire(current) : Effect.void))

  yield* Effect.addFinalizer(() =>
    Effect.suspend(() => {
      closed = true

      return Effect.andThen(Deferred.interrupt(stopped), Deferred.interrupt(generation.end))
    }),
  )

  const enter = Effect.gen(function* () {
    const current = generation

    if (closed) {
      return yield* Effect.interrupt
    }

    const dispatch = yield* current.confirm

    if (closed || current !== generation) {
      return yield* new WorkspaceError({ reason: 'Unavailable' })
    }

    return { current, dispatch }
  })

  const guard = <A, E>(stream: Stream.Stream<A, E>) =>
    Stream.unwrap(
      Effect.gen(function* () {
        if (closed) {
          return yield* Effect.interrupt
        }

        const current = generation
        const known = current.proven()
        const lease = yield* Effect.acquireRelease(Scope.fork(owner), Scope.close)
        const pull = yield* Scope.provide(Stream.toPull(stream), lease)

        return Stream.fromPull(Effect.succeed(pull)).pipe(
          Stream.tapError((failure) => {
            if (Predicate.isTagged(failure, 'RpcClientError')) {
              return retire(current)
            }

            return Predicate.isTagged(failure, 'SocketUnproven')
              ? current.doubt(known)
              : Effect.void
          }),
          Stream.interruptWhen(Deferred.await(stopped)),
        )
      }),
    )

  return { enter, failed, guard, disconnect: Effect.suspend(() => retire(generation)) }
})

export const refused = (request: HttpClientRequest.HttpClientRequest, cause?: WorkspaceError) =>
  new HttpClientError.HttpClientError({
    reason: new HttpClientError.TransportError({
      request,
      description: 'Workspace connection unavailable',
      cause,
    }),
  })

const commands = (
  client: HttpClient.HttpClient,
  token: Redacted.Redacted<string> | undefined,
  lifetime: Effect.Success<ReturnType<typeof connectionLifetime>>,
  access?: { lock: () => void; redirect: () => void },
) =>
  HttpClient.makeWith(
    (input: Effect.Effect<HttpClientRequest.HttpClientRequest>) =>
      Effect.gen(function* () {
        const request = yield* input

        if (request.url !== workspaceRpcPath && request.url !== workspaceUploadPath) {
          return yield* refused(request)
        }

        const { current, dispatch } = yield* lifetime.enter.pipe(
          Effect.tapError(({ reason }) =>
            reason === 'EnvironmentMismatch' && access ? Effect.sync(access.redirect) : Effect.void,
          ),
          Effect.mapError((failure) => refused(request, failure)),
        )

        const send = dispatch
          ? dispatch(request).pipe(Effect.mapError((cause) => refused(request, cause)))
          : client
              .execute(token ? HttpClientRequest.bearerToken(request, token) : request)
              .pipe(
                Effect.tap((reply) =>
                  reply.status === 401 && access
                    ? Effect.sync(access.lock)
                    : Effect.asVoid(reply.arrayBuffer),
                ),
              )

        return yield* send.pipe(
          Effect.tapError(() => (access ? lifetime.failed(current, dispatch) : Effect.void)),
          Effect.raceFirst(
            Deferred.await(current.end).pipe(Effect.mapError(() => refused(request))),
          ),
        )
      }),
    Effect.succeed,
  )

export const workspaceConnection = (target: Target, lock: () => void, redirect: () => void) =>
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

      const identify =
        target._tag === 'Local' ? Effect.succeed(undefined) : verifyHttp(target, transport)

      const lifetime = yield* connectionLifetime(identify)
      const constructor = yield* Socket.WebSocketConstructor

      const socket = workspaceSocketProtocol.pipe(
        Layer.provide(
          openedSocketLayer(url.href).pipe(
            Layer.provide(Layer.succeed(Socket.WebSocketConstructor, constructor)),
          ),
        ),
      )

      const http = Layer.succeed(
        HttpClient.HttpClient,
        commands(transport, token, lifetime, { lock, redirect }),
      )

      return Layer.mergeAll(
        Layer.succeed(WorkspaceTransport, {
          confirm: Effect.asVoid(lifetime.enter),
          disconnect: lifetime.disconnect,
        }),
        http,
        workspaceRecoveryReports(token).pipe(
          Layer.provide(Layer.succeed(HttpClient.HttpClient, commands(transport, token, lifetime))),
        ),
        workspaceWatches(socket, {
          token: () => token,
          lock,
          guard: lifetime.guard,
          ...(target._tag === 'Paired' && { verify: verifySocket(target), redirect }),
        }),
      )
    }),
  )
