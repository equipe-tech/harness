import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { RunId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import { Effect, FileSystem, Layer } from 'effect'
import { SqlClient } from 'effect/sql'

import { thread } from './agent-loop.fixture.ts'
import { savedWaits } from './background-waits.ts'
import { ProviderError } from './model-provider.ts'
import { recordRunEnd } from './run-end.ts'
import { endOnFailure } from './run-failure.ts'
import { threadDatabaseWorkers, threadDatabaseWriter } from './thread-database.ts'
import { ThreadStore } from './thread-store.ts'

const runId = RunId.make('run')

const opened = (id: number) =>
  ({
    _tag: 'CommandSessionOpened',
    runId,
    sessionId: id,
    background: {
      id,
      name: 'Deploy',
      command: 'true',
      completion: 'resume',
      status: 'running',
      startedAt: 1,
      lastLine: '',
    },
  }) as const

test.each([
  { access: 'its own connection', workers: () => Layer.empty },
  { access: 'the server workers', workers: threadDatabaseWorkers },
])('a wait cancelled while its run ends is not recorded, through $access', ({ workers }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-run-end-' })
    const database = join(directory, 'threads.sqlite')

    yield* Effect.gen(function* () {
      const store = yield* ThreadStore

      yield* store.appendBatch(thread, [opened(1), opened(2)])

      let cancelled = false

      const racing = {
        ...store,
        backgroundWaits: (id: ThreadId) =>
          Effect.tap(store.backgroundWaits(id), () => {
            if (cancelled) {
              return Effect.void
            }

            cancelled = true

            return Effect.flatMap(SqlClient.SqlClient, (sql) =>
              savedWaits(sql).release(id, [1]),
            ).pipe(Effect.provide(threadDatabaseWriter(database)), Effect.orDie)
          }),
      }

      yield* recordRunEnd(racing, thread, runId, [])

      expect(
        (yield* store.read(thread)).filter((event) => event._tag === 'RunEnded'),
      ).toMatchObject([{ waits: [{ id: 2, runId }] }])
    }).pipe(Effect.provide(ThreadStore.sqlite(database)), Effect.provide(workers(database)))
  }).pipe(
    Effect.scoped,
    Effect.provide(BunServices.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  ),
)

test('an account change and the failed end of its run are saved in one append', () =>
  Effect.gen(function* () {
    const store = yield* ThreadStore
    const batches: Array<ReadonlyArray<string>> = []

    const observed = ThreadStore.of({
      ...store,
      append: () => Effect.die('Expected one batch'),
      appendBatch: (id, events, ...rest) => {
        batches.push(events.map(({ _tag }) => _tag))

        return store.appendBatch(id, events, ...rest)
      },
    })

    yield* endOnFailure(
      observed,
      thread,
      runId,
      new ProviderError({ reason: 'AccountChanged', message: 'Changed.' }),
      { atRunEnd: () => Effect.succeed([]) },
    )

    expect(batches).toEqual([['ProviderAccountChanged', 'RunEnded']])
  }).pipe(
    Effect.provide(ThreadStore.sqlite(':memory:')),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  ))
