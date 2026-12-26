import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { Console, Effect, FileSystem, Schema } from 'effect'

import { turnCoverage } from './write-runtime/turn-coverage.ts'

const report = Effect.gen(function* () {
  const [directory, window] = Schema.decodeUnknownSync(
    Schema.Tuple([
      Schema.NonEmptyString,
      Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThan(0)),
    ]),
  )(Bun.argv.slice(2))

  const fs = yield* FileSystem.FileSystem

  if (yield* fs.exists(join(directory, '.recording'))) {
    throw new Error('Incomplete probe directory')
  }

  const text = yield* fs.readFileString(join(directory, 'main.json'))

  yield* Console.log(JSON.stringify(turnCoverage(text, window)))
})

await report.pipe(Effect.provide(BunFileSystem.layer), Effect.runPromise)
