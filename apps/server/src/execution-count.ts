import { Effect, Stream, SubscriptionRef } from 'effect'

export const makeExecutionCount = Effect.gen(function* () {
  const executions = yield* SubscriptionRef.make(0)

  const counted = <A, E, R>(execution: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      SubscriptionRef.update(executions, (count) => count + 1),
      () => execution,
      () => SubscriptionRef.update(executions, (count) => count - 1),
    )

  return {
    counted,
    activeRuns: SubscriptionRef.get(executions),
    working: SubscriptionRef.changes(executions).pipe(
      Stream.map((count) => count > 0),
      Stream.changes,
    ),
  }
})
