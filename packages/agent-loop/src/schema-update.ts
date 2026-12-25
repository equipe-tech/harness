import { Context, Effect } from 'effect'

export const ReportSchemaUpdate = Context.Reference<(updating: boolean) => Effect.Effect<void>>(
  'harness/ReportSchemaUpdate',
  { defaultValue: () => () => Effect.void },
)

export const reportUpdate = Effect.fnUntraced(function* <A, E, R>(update: Effect.Effect<A, E, R>) {
  const report = yield* ReportSchemaUpdate
  let reported = false

  const start = Effect.suspend(() => {
    reported = true

    return report(true)
  })

  return yield* Effect.raceFirst(
    update,
    Effect.sleep('1 second').pipe(
      Effect.andThen(Effect.uninterruptible(start)),
      Effect.andThen(Effect.never),
    ),
  ).pipe(Effect.ensuring(Effect.suspend(() => (reported ? report(false) : Effect.void))))
})
