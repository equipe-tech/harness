import { Database } from 'bun:sqlite'
import { beforeAll, expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { RunId, ThreadId } from '@harness/contracts/ids'
import { Array as Arr, Effect, Exit, FileSystem } from 'effect'

import type { AppendWrite } from '../../../../packages/agent-loop/src/database-protocol.ts'
import type { appendEvents as append } from '../../../../packages/agent-loop/src/database-worker-append.ts'
import { applyTaps, instrument } from './instrument.ts'
import { stageModule } from './staged-module.fixture.ts'
import { wp } from './worker-probe.ts'

const path = 'packages/agent-loop/src/database-worker-append.ts'
const runId = RunId.make('run')

const write = (id: string) => ({
  threadId: ThreadId.make(id),
  recordedAt: 23,
  events: [{ _tag: 'RunEnded', runId } as const],
})

const guardedEnd = (waits: Arr.NonEmptyReadonlyArray<number>): AppendWrite => {
  const threadId = ThreadId.make('waiting')

  return {
    threadId,
    recordedAt: 24,
    events: [{ _tag: 'RunEnded', runId, waits: Arr.map(waits, (id) => ({ id, runId })) }],
    unless: { threadId, waits },
  }
}

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const { directory, file, body } = yield* stageModule(path)

  const { appendEvents }: { appendEvents: typeof append } = yield* Effect.promise(
    () => import(file),
  )

  using db = new Database(':memory:')

  db.exec(`CREATE TABLE thread_events (thread_id TEXT, sequence INTEGER, payload TEXT,
    recorded_at INTEGER, output_zstd BLOB, CHECK(thread_id <> 'invalid'));
    INSERT INTO thread_events VALUES ('saved', 7, '{}', 1, NULL);
    CREATE TABLE background_waits (thread_id TEXT, id INTEGER, PRIMARY KEY (thread_id, id));
    INSERT INTO background_waits VALUES ('waiting', 2), ('other', 1)`)

  wp.init({ directory, hostOrigin: performance.timeOrigin, worker: 3 })

  const request = Effect.fnUntraced(function* (id: number, group: ReadonlyArray<AppendWrite>) {
    wp.arrive(id)

    wp.start(id, 'Append')

    const outcomes = yield* Effect.promise(() =>
      appendEvents(db, group, () => {
        db.run('BEGIN IMMEDIATE')

        return Promise.resolve()
      }),
    )

    wp.finish()

    return outcomes
  })

  const results = yield* request(17, [write('invalid'), write('saved'), guardedEnd([1])])
  const rows = db.query('SELECT thread_id, sequence FROM thread_events ORDER BY sequence').values()
  const retry = yield* request(18, [guardedEnd([2])])

  yield* Effect.promise(wp.flush)

  const output = join(directory, 'worker-3.json')
  const mode = (yield* fs.stat(output)).mode & 0o777
  const raw = yield* fs.readFileString(output)
  const repeated = yield* Effect.exit(Effect.tryPromise(wp.flush))
  const trace: unknown = JSON.parse(raw)

  return {
    body,
    mode,
    repeated,
    results,
    trace,
    rows,
    retry,
    savedWaits: db
      .query(`SELECT sequence, recorded_at, json_array_length(payload, '$.waits'),
      json_extract(payload, '$.waits[0].id'), json_extract(payload, '$.waits[0].runId')
      FROM thread_events WHERE thread_id = 'waiting'`)
      .values(),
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

test('inverting wait guard semantics fails the source pin even when all anchors match', () => {
  const drift = observed.body.replace('guard.threadId) !== null', 'guard.threadId) === null')

  expect(drift).not.toBe(observed.body)
  expect(applyTaps(path, drift)).toContain('guard.threadId) === null')
  expect(() => instrument(path, drift)).toThrow('Unreviewed source')
})

const span = [expect.any(Number), expect.any(Number)]

test('a failed shared insert records its own rollback and preserves the next sequence', () => {
  expect(observed.results).toMatchObject([
    { _tag: 'Rejected' },
    { _tag: 'Committed', receipts: [{ sequence: 8, recordedAt: 23 }] },
    { _tag: 'Superseded' },
  ])

  expect(observed.rows).toEqual([
    ['saved', 7],
    ['saved', 8],
  ])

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
          { thread: 'waiting', savepointSpan: span, releaseSpan: span },
        ],
      },
      { id: 18, committed: expect.any(Number) },
    ],
  })

  expect(observed.trace).not.toHaveProperty('requests.0.members.1.rollbackSpan')
  expect(observed.trace).not.toHaveProperty('requests.0.members.0.guardSpan')
  expect(observed.trace).not.toHaveProperty('requests.0.members.1.guardSpan')
})

test('a stale wait guard skips sequence and insert work until a refreshed retry', () => {
  expect(observed.results[2]).toEqual({ _tag: 'Superseded' })

  expect(observed.retry).toMatchObject([
    { _tag: 'Committed', receipts: [{ sequence: 1, recordedAt: 24 }] },
  ])

  expect(observed.savedWaits).toEqual([[1, 24, 1, 2, 'run']])

  const stale = 'requests.0.members.2'

  expect(observed.trace).toHaveProperty(`${stale}.guardSpan`, span)
  expect(observed.trace).not.toHaveProperty(`${stale}.maxSequenceSpan`)
  expect(observed.trace).not.toHaveProperty(`${stale}.maxBefore`)
  expect(observed.trace).toHaveProperty(`${stale}.insertSpans`, [])
  expect(observed.trace).not.toHaveProperty(`${stale}.rollbackSpan`)

  expect(observed.trace).toHaveProperty('requests.1.members', [
    expect.objectContaining({
      thread: 'waiting',
      guardSpan: span,
      maxBefore: 0,
      maxSequenceSpan: span,
      insertSpans: [span],
    }),
  ])

  expect(observed.trace).not.toHaveProperty('requests.1.members.0.savepointSpan')
  expect(observed.trace).not.toHaveProperty('requests.1.members.0.releaseSpan')
})

test('worker traces are private and a repeated flush cannot overwrite the file', () => {
  expect(observed.mode).toBe(0o600)
  expect(Exit.isFailure(observed.repeated)).toBe(true)
})
