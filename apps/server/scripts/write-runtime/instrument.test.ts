import { Database } from 'bun:sqlite'
import { beforeAll, expect, test } from 'bun:test'
import { dirname, join, resolve } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { RunId, ThreadId } from '@harness/contracts/ids'
import { Effect, FileSystem } from 'effect'

import type { appendEvents as append } from '../../../../packages/agent-loop/src/database-worker-append.ts'
import { applyTaps, instrument } from './instrument.ts'
import { wp } from './worker-probe.ts'

const path = 'packages/agent-loop/src/database-worker-append.ts'
const source = resolve(import.meta.dir, '../../../..', path)

const write = (id: string) => ({
  threadId: ThreadId.make(id),
  recordedAt: 23,
  events: [{ _tag: 'RunEnded', runId: RunId.make('run') } as const],
})

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped()
  const file = join(directory, 'write.ts')
  const body = yield* fs.readFileString(source)
  const imports = new Bun.Transpiler({ loader: 'ts' }).scanImports(body)

  for (const entry of imports.filter((entry) => entry.path.startsWith('./'))) {
    yield* fs.symlink(join(dirname(source), entry.path), join(directory, entry.path))
  }

  yield* fs.symlink(resolve(dirname(source), '../node_modules'), join(directory, 'node_modules'))

  yield* fs.symlink(import.meta.dir, join(directory, 'write-runtime'))

  yield* fs.writeFileString(file, instrument(path, body))

  const { appendEvents }: { appendEvents: typeof append } = yield* Effect.promise(
    () => import(file),
  )

  using db = new Database(':memory:')

  db.exec(`CREATE TABLE thread_events (thread_id TEXT, sequence INTEGER, payload TEXT,
    recorded_at INTEGER, output_zstd BLOB, CHECK(thread_id <> 'invalid'));
    INSERT INTO thread_events VALUES ('saved', 7, '{}', 1, NULL)`)

  wp.init({ directory, hostOrigin: performance.timeOrigin, worker: 3 })

  wp.arrive(17)

  wp.start(17, 'Append')

  const results = yield* Effect.promise(() =>
    appendEvents(db, [write('invalid'), write('saved')], () => {
      db.run('BEGIN IMMEDIATE')

      return Promise.resolve()
    }),
  )

  wp.finish()

  yield* Effect.promise(wp.flush)

  const raw = yield* fs.readFileString(join(directory, 'worker-3.json'))
  const trace: unknown = JSON.parse(raw)

  return {
    body,
    results,
    trace,
    rows: db.query('SELECT thread_id, sequence FROM thread_events ORDER BY sequence').values(),
  }
})

let observed: Effect.Success<typeof fixture>

beforeAll(async () => {
  observed = await fixture.pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
})

test('a changed append statement stops instrumentation even when all anchors match', () => {
  const drift = observed.body.replace('MAX(sequence)', 'MIN(sequence)')

  expect(drift).not.toBe(observed.body)
  expect(applyTaps(path, drift)).toContain('MIN(sequence)')
  expect(() => instrument(path, drift)).toThrow('Unreviewed source')
})

test('a failed shared insert records its own rollback and preserves the next sequence', () => {
  expect(observed.results).toMatchObject([
    { _tag: 'Rejected' },
    { _tag: 'Committed', receipts: [{ sequence: 8, recordedAt: 23 }] },
  ])

  expect(observed.rows).toEqual([
    ['saved', 7],
    ['saved', 8],
  ])

  const span = [expect.any(Number), expect.any(Number)]

  const shared = {
    savepointSpan: span,
    releaseSpan: span,
    maxSequenceSpan: span,
    insertSpans: [span],
  }

  expect(observed.trace).toMatchObject({
    worker: 3,
    requests: [
      {
        id: 17,
        committed: expect.any(Number),
        members: [
          { ...shared, thread: 'invalid', maxBefore: 0, rollbackSpan: span },
          { ...shared, thread: 'saved', maxBefore: 7 },
        ],
      },
    ],
  })

  expect(observed.trace).not.toHaveProperty('requests.0.members.1.rollbackSpan')
})
