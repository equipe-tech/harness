import { BunServices } from '@effect/platform-bun'
import { Context, Effect } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

export const ReportSchemaUpdate = Context.Reference<(updating: boolean) => Effect.Effect<void>>(
  'harness/ReportSchemaUpdate',
  { defaultValue: () => () => Effect.void },
)

const readFile = (filename: string) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

    yield* spawner.exitCode(
      ChildProcess.make('cat', [filename], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' }),
    )
  }).pipe(Effect.provide(BunServices.layer), Effect.ignore)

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
