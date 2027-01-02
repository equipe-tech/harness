import { Deferred, Effect, Fiber } from 'effect'
import { Statement } from 'effect/sql'

export const holdRead = Effect.fnUntraced(function* <A, E>(
  query: string,
  read: Effect.Effect<A, E>,
) {
  const started = yield* Deferred.make<void>()
  const release = yield* Deferred.make<void>()

  const block: Statement.Transformer = (statement) =>
    statement.compile()[0].includes(query)
      ? Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.as(statement),
        )
      : Effect.succeed(statement)

  const fiber = yield* Effect.forkChild(
    read.pipe(Effect.provideService(Statement.CurrentTransformer, block)),
  )

  yield* Deferred.await(started)

  return { release: Deferred.succeed(release, undefined), result: Fiber.join(fiber) }
})
