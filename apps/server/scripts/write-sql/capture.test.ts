import { beforeAll, expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { Effect, FileSystem } from 'effect'

import { loadTrace } from './writer-trace.ts'

const run = Effect.fnUntraced(function* (blockSnapshot: boolean) {
  const fs = yield* FileSystem.FileSystem
  const parent = yield* fs.makeTempDirectoryScoped()
  const snapshot = join(parent, 'agent-loop-simulated-2-threads-1.sqlite')
  const output = join(parent, 'writer.trace')
  const capture = join(import.meta.dir, '../write-sql-capture.ts')

  if (blockSnapshot) {
    yield* fs.makeDirectory(snapshot)
  }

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
      env: {
        ...process.env,
        WRITE_SQL_CAPTURE: output,
        ...(!blockSnapshot && { WRITE_SQL_STAGED: join(parent, 'decoy') }),
      },
      stdout: 'ignore',
      stderr: 'pipe',
    },
  )

  const [code, error] = yield* Effect.promise(() =>
    Promise.all([child.exited, child.stderr.text()]),
  )

  const trace = !blockSnapshot && (yield* fs.exists(output)) ? loadTrace(output) : undefined

  const ends = trace?.steps.flatMap((step) =>
    step._tag === 'Append'
      ? step.group.flatMap(({ events }, index) =>
          step.outcomes[index]?._tag === 'Committed'
            ? events.filter((event) => event._tag === 'RunEnded' && event.failure === undefined)
            : [],
        )
      : [],
  )

  return {
    code,
    error,
    files: (yield* fs.readDirectory(parent)).toSorted(),
    ends: ends?.length,
    snapshots: trace?.steps.filter(
      (step) => step._tag === 'Query' && step.text === 'PRAGMA wal_checkpoint(TRUNCATE)',
    ).length,
  }
})

type Result = Effect.Success<ReturnType<typeof run>>

let results: { failure: Result; success: Result }

beforeAll(async () => {
  results = await Effect.all({ failure: run(true), success: run(false) }).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.runPromise,
  )
}, 35_000)

test('a failed snapshot after the last warm turn publishes no writer trace', () => {
  expect(results.failure.error).toContain('FileSystem.copyFile')
  expect(results.failure.code).toBe(1)
  expect(results.failure.files).toEqual(['agent-loop-simulated-2-threads-1.sqlite'])
})

test('a successful capture ignores inherited staging paths and publishes only the trace and snapshot', () => {
  expect(results.success).toMatchObject({
    code: 0,
    files: ['agent-loop-simulated-2-threads-1.sqlite', 'writer.trace'],
    ends: 2,
    snapshots: 1,
  })
})
