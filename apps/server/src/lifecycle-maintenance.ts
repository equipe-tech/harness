import { Cause, Effect } from 'effect'

export const maintenanceJob = (job: 'Deadlines' | 'Interruptions' | 'Completion') => {
  let failing = false

  return <A, E, R>(work: Effect.Effect<A, E, R>) =>
    work.pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          failing = false
        }),
      ),
      Effect.tapCause((cause) =>
        Effect.suspend(() => {
          if (failing || Cause.hasInterruptsOnly(cause)) {
            return Effect.void
          }

          failing = true

          return Effect.logWarning('Lifecycle maintenance failed.', { job }, cause)
        }),
      ),
    )
}
