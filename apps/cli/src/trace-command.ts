import {
  recoveryTraceFile,
  rotatedTraceFile,
  serverTraceFile,
} from '@harness/contracts/server-trace'
import { localDatabase } from '@harness/server/local-connection'
import { Clock, Console, Data, Duration, Effect, FileSystem, Option, Schema } from 'effect'
import { Command, Flag } from 'effect/cli'

import { reportError } from './terminal-output.ts'
import { summarizeTrace } from './trace-summary.ts'

const readTraceLines = (path: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readFileString(path)).pipe(
    Effect.map((text) => text.split('\n')),
    Effect.catchIf(
      (error) => error.reason._tag === 'NotFound',
      () => Effect.succeed([]),
    ),
  )

class TraceRotated extends Data.TaggedError('TraceRotated') {
  override get message() {
    return 'the trace kept rotating while it was read'
  }
}

const traceIdentity = (path: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => fs.stat(path)).pipe(
    Effect.map(({ ino }) => Option.getOrUndefined(ino)),
    Effect.orElseSucceed(() => undefined),
  )

const readTraceGeneration = (file: string) =>
  Effect.gen(function* () {
    const before = yield* traceIdentity(file)
    const lines = yield* Effect.forEach([rotatedTraceFile(file), file], readTraceLines)

    if ((yield* traceIdentity(file)) !== before) {
      return yield* new TraceRotated()
    }

    return lines.flat()
  }).pipe(Effect.retry({ while: (error) => error._tag === 'TraceRotated', times: 3 }))

export const traceCommand = Command.make(
  'trace',
  {
    since: Flag.String('since').pipe(
      Flag.withSchema(Schema.DurationFromString),
      Flag.optional,
      Flag.withDescription('Summarize only the most recent duration, such as "2 hours".'),
    ),
  },
  ({ since }) =>
    Effect.gen(function* () {
      const file = serverTraceFile(yield* localDatabase)
      const lines = yield* readTraceGeneration(file)

      const recoveries = yield* readTraceGeneration(recoveryTraceFile(file)).pipe(
        Effect.catch((error) =>
          Console.warn(`Could not read browser recovery reports: ${error.message}.`).pipe(
            Effect.as([]),
          ),
        ),
      )

      const now = yield* Clock.currentTimeMillis

      yield* Console.log(
        summarizeTrace(
          file,
          lines,
          Option.map(since, (window) => now - Duration.toMillis(window)),
          recoveries,
        ),
      )
    }).pipe(
      Effect.catch((error) =>
        Effect.sync(() => reportError(`Could not read the Harness trace: ${error.message}.`)),
      ),
    ),
).pipe(Command.withDescription('Summarize what the local server did and what it cost.'))
