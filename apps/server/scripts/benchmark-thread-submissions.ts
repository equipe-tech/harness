import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { residentDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { Console, Effect, FileSystem } from 'effect'
import { Command, Flag } from 'effect/cli'

import { runSubmissionBatch } from './thread-submission-batch.ts'

const count = (name: string, fallback: number, min = 1) =>
  Flag.Int(name).pipe(
    Flag.filter(
      (value) => Number.isSafeInteger(value) && value >= min,
      () => `--${name} requires an integer of at least ${min}`,
    ),
    Flag.withDefault(fallback),
  )

const options = {
  threads: count('threads', 64).pipe(Flag.withDescription('Number of distinct threads to submit.')),
  concurrency: count('concurrency', 32).pipe(
    Flag.withDescription('Maximum submissions waiting for receipts.'),
  ),
  reads: count('reads', 0, 0).pipe(
    Flag.withDescription(
      'Hold the provider for this many workspace reads per phase. Zero replies immediately.',
    ),
  ),
}

const program = Command.make(
  'thread-submissions',
  options,
  Effect.fnUntraced(function* (config) {
    const fs = yield* FileSystem.FileSystem
    const temporary = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-submissions-' })
    const directory = yield* fs.realPath(temporary)
    const database = join(directory, 'threads.sqlite')
    const cwd = join(directory, 'project')

    yield* fs.makeDirectory(cwd)

    const result = yield* runSubmissionBatch(database, directory, cwd, config).pipe(
      Effect.provide(residentDatabaseWorkers(database)),
      Effect.scoped,
    )

    yield* Console.log(JSON.stringify(result))

    if (result.accepted !== config.threads) {
      process.exitCode = 1
    }
  }),
)

await Command.runWith(program, { version: '1' })(Bun.argv.slice(2)).pipe(
  Effect.scoped,
  Effect.provide(BunServices.layer),
  Effect.timeout('3 minutes'),
  Effect.runPromise,
)
