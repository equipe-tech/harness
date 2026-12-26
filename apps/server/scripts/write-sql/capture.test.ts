import { beforeAll, expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { Effect, FileSystem } from 'effect'

const failedSnapshot = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const parent = yield* fs.makeTempDirectoryScoped()
  const snapshot = join(parent, 'agent-loop-simulated-2-threads-1.sqlite')
  const output = join(parent, 'writer.trace')
  const capture = join(import.meta.dir, '../write-sql-capture.ts')

  yield* fs.makeDirectory(snapshot)

  const child = Bun.spawn(
    [
      process.execPath,
      capture,
      '--tool',
      'simulated',
      '--threads',
      '1',
      '--turns',
      '1',
      '--snapshot-dir',
      parent,
    ],
    {
      env: { ...process.env, WRITE_SQL_CAPTURE: output },
      stdout: 'ignore',
      stderr: 'pipe',
    },
  )

  const [code, error] = yield* Effect.promise(() =>
    Promise.all([child.exited, child.stderr.text()]),
  )

  return { code, error, files: yield* fs.readDirectory(parent) }
})

let observed: Effect.Success<typeof failedSnapshot>

beforeAll(async () => {
  observed = await failedSnapshot.pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.runPromise,
  )
}, 35_000)

test('a failed snapshot after the last warm turn publishes no writer trace', () => {
  expect(observed.error).toContain('FileSystem.copyFile')
  expect(observed.code).toBe(1)
  expect(observed.files).toEqual(['agent-loop-simulated-2-threads-1.sqlite'])
})
