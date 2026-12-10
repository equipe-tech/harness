import { rotatedTraceFile, serverTraceFile } from '@harness/contracts/server-trace'
import { Clock, Console, Duration, Effect, FileSystem, Option, Schema } from 'effect'
import { Command, Flag } from 'effect/cli'

import { localDatabase } from './server-client.ts'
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
      const lines = yield* Effect.forEach([rotatedTraceFile(file), file], readTraceLines)
      const now = yield* Clock.currentTimeMillis

      yield* Console.log(
        summarizeTrace(
          file,
          lines.flat(),
          Option.map(since, (window) => now - Duration.toMillis(window)),
        ),
      )
    }).pipe(
      Effect.catch((error) =>
        Effect.sync(() => reportError(`Could not read the Harness trace: ${error.message}.`)),
      ),
    ),
).pipe(Command.withDescription('Summarize what the local server did and what it cost.'))
