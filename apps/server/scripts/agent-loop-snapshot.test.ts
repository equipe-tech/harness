import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { ThreadId } from '@harness/contracts/ids'
import { Effect, FileSystem, Result } from 'effect'

import { adoptSnapshot } from './agent-loop-database.ts'
import { checkpoint } from './event-storage.ts'
import { seedDatabase } from './thread-history-workload.ts'

const ended = (run: number) => JSON.stringify({ _tag: 'RunEnded', runId: String(run) })

test('failed runs keep their turn number but do not qualify a snapshot for cold resume', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const cwd = yield* fs.makeTempDirectoryScoped()
    const id = ThreadId.make('resume')
    const targets = [{ id, cwd }]
    const payloads = Array.from({ length: 2999 }, (_, index) => ended(index))

    payloads.push(
      JSON.stringify({
        _tag: 'RunEnded',
        runId: 'failed',
        failure: { reason: 'ThreadStoreFailed', message: 'Write failed' },
      }),
    )

    const source = join(cwd, 'source.sqlite')
    const short = join(cwd, 'short.sqlite')

    seedDatabase(source, cwd, [{ id, payloads }])

    using db = new Database(source)

    checkpoint(db)

    yield* fs.copyFile(source, short)

    const ordinary = yield* adoptSnapshot(short, join(cwd, 'ordinary.sqlite'), targets, false)

    expect(ordinary.turns).toBe(3000)

    const rejected = yield* Effect.result(
      adoptSnapshot(short, join(cwd, 'cold.sqlite'), targets, true),
    )

    expect(Result.isFailure(rejected)).toBe(true)

    const eligible = join(cwd, 'eligible.sqlite')

    db.run('INSERT INTO thread_events (thread_id, sequence, payload) VALUES (?, 3001, ?)', [
      id,
      ended(2999),
    ])

    checkpoint(db)

    yield* fs.copyFile(source, eligible)

    const cold = yield* adoptSnapshot(eligible, join(cwd, 'ready.sqlite'), targets, true)

    expect(cold.turns).toBe(3001)
  }).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  ))
