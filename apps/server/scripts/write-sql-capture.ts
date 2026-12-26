import { BunRuntime, BunServices } from '@effect/platform-bun'
import { Console, Effect, FileSystem } from 'effect'

import { recordedWorker } from './write-sql/recorded-worker.ts'
import { publishStaged } from './write-sql/writer-trace.ts'

const recordBenchmark = (staged: string) => {
  const Recorded = recordedWorker(staged)

  process.on('exit', () => {
    if (!Recorded.published) {
      process.exitCode = 1
    }
  })

  globalThis.Worker = Recorded

  return import('./benchmark-agent-loop.ts')
}

const runBenchmark = (staged: string) =>
  Effect.acquireUseRelease(
    Effect.sync(() =>
      Bun.spawn(
        [process.execPath, ...(Bun.isStandaloneExecutable ? [] : [Bun.main]), ...Bun.argv.slice(2)],
        {
          env: { ...process.env, WRITE_SQL_STAGED: staged },
          stdio: ['inherit', 'inherit', 'inherit'],
        },
      ),
    ),
    (benchmark) => Effect.promise(() => benchmark.exited),
    (benchmark) =>
      Effect.promise(() => {
        benchmark.kill()

        return benchmark.exited
      }),
  ).pipe(Effect.map((code) => code === 0))

const capture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const output = process.env.WRITE_SQL_CAPTURE

  if (!output) {
    throw new Error('WRITE_SQL_CAPTURE names the file for the writer trace')
  }

  if (yield* fs.exists(output)) {
    throw new Error(`${output} already exists`)
  }

  if (!Bun.argv.slice(2).includes('--turns')) {
    throw new Error('Pass --turns to verify the complete workload before publishing a trace')
  }

  if (!(yield* publishStaged(output, runBenchmark))) {
    yield* Console.error(`The benchmark ended without a writer trace in ${output}`)

    process.exitCode = 1
  }
})

const staged = process.env.WRITE_SQL_STAGED

if (staged) {
  await recordBenchmark(staged)
} else {
  BunRuntime.runMain(capture.pipe(Effect.provide(BunServices.layer)))
}
