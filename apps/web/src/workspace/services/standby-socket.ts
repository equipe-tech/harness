import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Cause, Deferred, Effect, Exit, Result, Scope } from 'effect'
import { RpcClient } from 'effect/rpc'

import { workspaceFailure } from './workspace-failure.ts'

type Attempt = { readonly scope: Scope.Closeable; lost: boolean }

type Request<A, E> = { readonly answer: Deferred.Deferred<A, E>; socket?: Attempt }

const isTransient = (cause: Cause.Cause<{ readonly _tag: string }>) => {
  const error = Cause.findError(cause)

  return (
    !Cause.hasDies(cause) &&
    Result.isSuccess(error) &&
    workspaceFailure(error.success).reason === 'Unavailable'
  )
}

export const standbySocket = Effect.fnUntraced(function* <
  A,
  E extends { readonly _tag: string },
  R,
>(open: Effect.Effect<A, E, R | Scope.Scope>) {
  const owner = yield* Scope.fork(yield* Effect.scope)
  const opening = new Set<Attempt>()
  const requests = new Set<Request<A, E | WorkspaceError>>()
  let ready: { readonly attempt: Attempt; readonly socket: A } | undefined

  const close = ({ scope }: Attempt) =>
    Effect.asVoid(Effect.forkIn(Scope.close(scope, Exit.void), owner))

  const nextRequest = () => {
    const [request] = requests

    if (request) {
      requests.delete(request)
    }

    return request
  }

  const failed = (attempt: Attempt, cause: Cause.Cause<E | WorkspaceError>) =>
    Effect.gen(function* () {
      if (!opening.delete(attempt)) {
        return
      }

      const request =
        opening.size < requests.size || !isTransient(cause) ? nextRequest() : undefined

      if (request) {
        yield* Deferred.failCause(request.answer, cause)
      }

      yield* close(attempt)
    })

  const proven = (attempt: Attempt, socket: A) =>
    Effect.gen(function* () {
      if (attempt.lost) {
        return yield* failed(attempt, Cause.fail(new WorkspaceError({ reason: 'Unavailable' })))
      }

      if (!opening.delete(attempt)) {
        return
      }

      const request = nextRequest()

      if (request) {
        request.socket = attempt

        yield* Deferred.succeed(request.answer, socket)

        return
      }

      ready = { attempt, socket }

      const surplus = Array.from(opening)

      opening.clear()

      yield* Effect.forEach(surplus, close, { discard: true })
    })

  const dial = Effect.gen(function* () {
    const attempt: Attempt = { scope: yield* Scope.fork(owner), lost: false }

    opening.add(attempt)

    const onDisconnect = Effect.suspend(() => {
      attempt.lost = true

      if (ready?.attempt !== attempt) {
        return Effect.void
      }

      ready = undefined

      return close(attempt)
    })

    yield* open.pipe(
      Scope.provide(attempt.scope),
      Effect.provideService(RpcClient.ConnectionHooks, { onConnect: Effect.void, onDisconnect }),
      Effect.matchCauseEffect({
        onSuccess: (socket) => Effect.uninterruptible(proven(attempt, socket)),
        onFailure: (cause) => Effect.uninterruptible(failed(attempt, cause)),
      }),
      Effect.forkIn(attempt.scope),
    )
  })

  const claim = Effect.gen(function* () {
    const request: Request<A, E | WorkspaceError> = {
      answer: yield* Deferred.make<A, E | WorkspaceError>(),
    }

    yield* Effect.addFinalizer(() => {
      requests.delete(request)

      return request.socket ? Scope.close(request.socket.scope, Exit.void) : Effect.void
    })

    if (ready) {
      const { attempt, socket } = ready

      ready = undefined

      request.socket = attempt

      yield* Deferred.succeed(request.answer, socket)
    } else {
      requests.add(request)
    }

    while (opening.size <= requests.size) {
      yield* dial
    }

    return request.answer
  })

  yield* Effect.uninterruptible(dial)

  return Effect.flatMap(Effect.uninterruptible(claim), Deferred.await)
})
