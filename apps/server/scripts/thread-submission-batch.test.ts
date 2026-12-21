import { beforeAll, expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { threadDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { ThreadId } from '@harness/contracts/ids'
import { withThreadLock } from '@harness/thread-runtime/thread-runtime'
import { Effect, FileSystem } from 'effect'

import { runSubmissionBatch } from './thread-submission-batch.ts'

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.realPath(yield* fs.makeTempDirectoryScoped())
  const database = join(directory, 'threads.sqlite')
  const cwd = join(directory, 'project')

  yield* fs.makeDirectory(cwd)

  const submit = runSubmissionBatch(database, directory, cwd, {
    threads: 2,
    concurrency: 2,
    reads: 1,
  })

  return { database, submit }
})

const busy = Effect.gen(function* () {
  const { database, submit } = yield* fixture

  return yield* withThreadLock(database, ThreadId.make('actor-0'), submit).pipe(
    Effect.provide(threadDatabaseWorkers(database)),
  )
})

let report: Effect.Success<typeof busy>

beforeAll(async () => {
  report = await busy.pipe(
    Effect.scoped,
    Effect.provide(BunServices.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
})

test('a busy thread skips active reads and the accepted thread finishes its held reply', () => {
  expect(report).toMatchObject({
    accepted: 1,
    rejected: { Busy: 1 },
    active: null,
    requests: 1,
    events: 5,
    afterReleaseMs: null,
    turnsPerSecond: null,
  })
})
