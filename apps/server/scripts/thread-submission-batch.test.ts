import { Database } from 'bun:sqlite'
import { beforeAll, expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { threadDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { ThreadId } from '@harness/contracts/ids'
import { withThreadLock } from '@harness/thread-runtime/thread-runtime'
import { Effect, FileSystem, Layer } from 'effect'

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

const altered = (trigger: string) =>
  Effect.gen(function* () {
    const { database, submit } = yield* fixture

    return yield* Effect.gen(function* () {
      yield* Layer.build(ThreadStore.sqlite(database))

      using db = new Database(database)

      db.exec(trigger)

      const reason = yield* Effect.flip(submit)

      const events = db
        .query(`SELECT thread_id, json_extract(payload, '$._tag') FROM thread_events
          WHERE sequence = 1 OR sequence = 5 ORDER BY thread_id, sequence`)
        .values()

      return { reason: reason.message, events }
    }).pipe(Effect.provide(threadDatabaseWorkers(database)))
  })

const scenarios = Effect.all({
  busy,
  stopped: altered(`CREATE TRIGGER stop_before_provider BEFORE INSERT ON thread_events
    WHEN NEW.thread_id = 'actor-0' AND json_extract(NEW.payload, '$._tag') = 'InputAccepted'
    BEGIN SELECT RAISE(ABORT, 'cannot accept queued input'); END`),
  swapped: altered(`CREATE TRIGGER swap_prompt AFTER INSERT ON thread_events
    WHEN NEW.thread_id = 'actor-0' AND NEW.sequence = 1
    BEGIN UPDATE thread_events SET payload = json_set(payload, '$.text', 'Start 1')
      WHERE thread_id = NEW.thread_id AND sequence = 1; END;
    CREATE TRIGGER restore_prompt AFTER INSERT ON thread_events
    WHEN NEW.thread_id = 'actor-0' AND NEW.sequence = 3
    BEGIN UPDATE thread_events SET payload = json_set(payload, '$.text', 'Start 0')
      WHERE thread_id = NEW.thread_id AND sequence = 1; END`),
})

let observed: Effect.Success<typeof scenarios>

beforeAll(async () => {
  observed = await scenarios.pipe(
    Effect.scoped,
    Effect.provide(BunServices.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
})

test('a busy thread skips active reads and the accepted thread finishes its held reply', () => {
  expect(observed.busy).toMatchObject({
    accepted: 1,
    rejected: { Busy: 1 },
    active: null,
    requests: 1,
    events: 5,
    afterReleaseMs: null,
    turnsPerSecond: null,
  })
})

test('an exit after a receipt names the missing thread and releases the other reply', () => {
  expect(observed.stopped).toEqual({
    reason: 'Thread actor-0 exited before reaching the provider',
    events: [
      ['actor-0', 'InputQueued'],
      ['actor-1', 'InputQueued'],
      ['actor-1', 'RunEnded'],
    ],
  })
})

test('rejects a swapped provider prompt even when the saved events look correct', () => {
  expect(observed.swapped.reason).toBe('Unexpected prompt for actor-0')
})
