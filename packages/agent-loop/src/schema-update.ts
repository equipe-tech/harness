import { Context, Effect } from 'effect'

export const ReportSchemaUpdate = Context.Reference<(updating: boolean) => Effect.Effect<void>>(
  'harness/ReportSchemaUpdate',
  { defaultValue: () => () => Effect.void },
)

const readLimit = '30 seconds'

const readFile = (filename: string) =>
  Effect.gen(function* () {
    const reader = yield* Effect.acquireRelease(
      Effect.try(() =>
        Bun.spawn(['/bin/cat', filename], {
          env: {},
          stdin: 'ignore',
          stdout: 'ignore',
          stderr: 'ignore',
        }),
      ),
      (process) => Effect.sync(() => process.kill('SIGKILL')),
    )

    reader.unref()

    yield* Effect.promise(() => reader.exited)
  }).pipe(Effect.scoped, Effect.timeout(readLimit), Effect.ignore)

export const ReadSavedHistory = Context.Reference<(filename: string) => Effect.Effect<void>>(
  'harness/ReadSavedHistory',
  { defaultValue: () => readFile },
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
