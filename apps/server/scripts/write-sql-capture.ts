import { BunServices } from '@effect/platform-bun'
import { Effect, FileSystem } from 'effect'

import { recordedWorker } from './write-sql/recorded-worker.ts'
import { publishStaged } from './write-sql/writer-trace.ts'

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

  const { runBenchmark } = yield* Effect.promise(() => import('./benchmark-agent-loop.ts'))

  yield* publishStaged(output, (staged) =>
    runBenchmark(recordedWorker(staged)).pipe(Effect.as(true)),
  )
})

await capture.pipe(Effect.provide(BunServices.layer), Effect.runPromise)
