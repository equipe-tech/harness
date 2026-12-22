import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { CellId, InputId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Effect, FileSystem } from 'effect'

import { hasCompressedReply } from './history-compression.ts'
import { readHistoryRows } from './saved-thread-history.ts'
import { originalPayload, storeEventPayload } from './stored-tool-output.ts'
import { threadDatabaseWorkers } from './thread-database.ts'
import { readInputReceiptEvents, ThreadStore } from './thread-store.ts'

const thread = ThreadId.make('history')
const runId = RunId.make('run')
const inputId = InputId.make('answer')
const toolCallId = ToolCallId.make('call')
const text = '\uFEFFação 🌿\u0000\n"\\'.repeat(1024)

const reply = (content: string) => ({
  _tag: 'ToolCallFinished' as const,
  runId,
  toolCallId,
  outcome: { _tag: 'Completed' as const, content },
})

test('only moves eligible completed text that saves space and preserves JSON values', () => {
  const boundary = reply('🌿'.repeat(256))
  const { payload, output } = storeEventPayload(boundary)

  expect(output).toBeInstanceOf(Uint8Array)
  expect(originalPayload({ payload, output_zstd: output })).toEqual(JSON.stringify(boundary))

  const short = reply('x'.repeat(1023))
  const unpaired = reply(text + String.fromCharCode(0xd8_00))
  const structured = { ...short, outcome: { _tag: 'Completed' as const, content: { text } } }
  const failed = { ...short, outcome: { _tag: 'Failed' as const, message: text } }

  for (const event of [short, unpaired, structured, failed]) {
    expect(storeEventPayload(event)).toEqual({ payload: JSON.stringify(event), output: null })
  }
})

test('decodes a saved v1 frame and rejects an unknown version, altered size or conflicting content', () =>
  Effect.gen(function* () {
    const payload =
      '{"_tag":"ToolCallFinished","runId":"run","toolCallId":"call","outcome":{"_tag":"Completed","zstd":{"version":1,"bytes":1129,"characters":617,"checksum":4251728309}}}'

    const row = {
      sequence: 7,
      recordedAt: 105,
      payload,
      output_zstd: Buffer.from('28b52ffd6000035d000020f09f8cbf0100f9559708', 'hex'),
    }

    const saved = yield* readHistoryRows([row], 0)

    expect(saved.events).toEqual([{ ...reply('🌿'.repeat(256)), sequence: 7, recordedAt: 105 }])
    expect(saved.characters).toBe(617)

    for (const invalid of [
      payload.replace('"version":1', '"version":2'),
      payload.replace('"bytes":1129', '"bytes":129'),
      payload.replace('"characters":617', '"characters":17'),
      payload.replace('"zstd":', '"content":"other","zstd":'),
    ]) {
      const error = yield* Effect.flip(readHistoryRows([{ ...row, payload: invalid }], 0))

      expect(error._tag).toBe('SchemaError')
      expect(error.message).toBe('Invalid thread event payload at sequence 7.')
    }
  }).pipe(Effect.runPromise))

test('accounts for expanded JSON and reuses a compressed nested result under cache pressure', () =>
  Effect.gen(function* () {
    const event = { ...reply(text), nested: { cellId: CellId.make('cell'), line: 1 } }
    const { payload, output } = storeEventPayload(event)
    const row = { sequence: 1, recordedAt: 42, payload, output_zstd: output }
    const expanded = yield* readHistoryRows([row], 0)

    expect(expanded.characters).toBe(JSON.stringify(event).length)

    const retained = yield* readHistoryRows([row], 0, 0)

    expect(retained.characters).toBeLessThan(text.length)
    expect(retained.events.some(hasCompressedReply)).toBe(true)
    expect(retained.events).toEqual([{ ...event, sequence: 1, recordedAt: 42 }])
  }).pipe(Effect.runPromise))

test('checks the uncompressed byte budget before reading a compressed log', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const filename = join(yield* fs.makeTempDirectoryScoped(), 'log.sqlite')

    yield* ThreadStore.use((store) =>
      Effect.gen(function* () {
        yield* store.append(thread, reply('🌿'.repeat(16_384)))

        using db = new Database(filename)

        db.run(`WITH RECURSIVE copies(n) AS (
          SELECT 2 UNION ALL SELECT n + 1 FROM copies WHERE n < 512
        ) INSERT INTO thread_events (thread_id, sequence, payload, recorded_at, output_zstd)
          SELECT thread_id, n, payload, recorded_at, output_zstd FROM copies CROSS JOIN thread_events WHERE sequence = 1`)

        expect((yield* Effect.flip(store.readLog(thread, { source: 'tool' }))).message).toBe(
          'Log exceeds the read budget. Narrow from, through or source.',
        )
      }),
    ).pipe(Effect.provide(ThreadStore.sqlite(filename)))
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise))

test('an unfiltered log counts the uncompressed bytes up to exactly 32 MiB', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const filename = join(yield* fs.makeTempDirectoryScoped(), 'limit.sqlite')

    yield* ThreadStore.use((store) =>
      Effect.gen(function* () {
        const content = 'x'.repeat(33_554_432 - JSON.stringify(reply('')).length)
        const over = ThreadId.make('over')
        const saved = yield* store.append(thread, reply(content))

        yield* store.append(over, reply(content + 'x'))

        using db = new Database(filename, { readonly: true })

        expect(
          db
            .query(
              `SELECT json_extract(payload, '$.outcome.zstd.bytes') FROM thread_events
              WHERE output_zstd IS NOT NULL ORDER BY thread_id`,
            )
            .values(),
        ).toEqual([[33_554_432], [33_554_433]])

        expect(yield* store.readLog(thread, {})).toEqual([saved])

        expect((yield* Effect.flip(store.readLog(over, {}))).message).toBe(
          'Log exceeds the read budget. Narrow from, through or source.',
        )
      }),
    ).pipe(Effect.provide(ThreadStore.sqlite(filename)))
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise))

test('adds the time and frame columns to a table that has neither', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const filename = join(yield* fs.makeTempDirectoryScoped(), 'first.sqlite')
    using db = new Database(filename)

    db.run(
      'CREATE TABLE thread_events (thread_id TEXT, sequence INTEGER, payload TEXT, PRIMARY KEY(thread_id, sequence)) WITHOUT ROWID',
    )

    yield* ThreadStore.use((store) =>
      Effect.gen(function* () {
        const saved = yield* store.append(thread, reply(text))

        expect(yield* store.read(thread)).toEqual([saved])
      }),
    ).pipe(Effect.provide(ThreadStore.sqlite(filename)))

    expect(
      db.query('SELECT typeof(recorded_at), typeof(output_zstd) FROM thread_events').values(),
    ).toEqual([['integer', 'blob']])
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise))

const history = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const filename = join(yield* fs.makeTempDirectoryScoped(), 'history.sqlite')
  using db = new Database(filename)

  db.run(
    'CREATE TABLE thread_events (thread_id TEXT, sequence INTEGER, payload TEXT, recorded_at INTEGER, PRIMARY KEY(thread_id, sequence)) WITHOUT ROWID',
  )

  const legacy = JSON.stringify(reply('legacy'))

  db.run('INSERT INTO thread_events VALUES (?, 1, ?, 7)', [thread, legacy])

  const first = { ...reply('legacy'), sequence: 1, recordedAt: 7 }

  const appended = yield* ThreadStore.use((store) =>
    Effect.gen(function* () {
      expect(yield* store.read(thread)).toEqual([first])

      const events = yield* store.appendBatch(thread, [
        { _tag: 'QuestionAnswered', runId, inputId, toolCallId, text: 'Continue' },
        reply(text),
      ])

      expect(yield* store.readForFollow(thread, 1)).toEqual([first, ...events])
      expect(yield* store.readLog(thread, { source: 'tool', from: 3 })).toEqual(events.slice(1))

      return events
    }),
  ).pipe(
    Effect.provide(ThreadStore.sqlite(filename)),
    Effect.provide(threadDatabaseWorkers(filename)),
  )

  expect(
    db.query('SELECT payload, output_zstd FROM thread_events WHERE sequence = 1').values(),
  ).toEqual([[legacy, null]])

  expect(
    db
      .query(
        "SELECT json_extract(payload, '$._tag'), json_extract(payload, '$.outcome._tag'), json_type(payload, '$.outcome.content'), typeof(output_zstd) FROM thread_events WHERE sequence = 3",
      )
      .values(),
  ).toEqual([['ToolCallFinished', 'Completed', null, 'blob']])

  expect(yield* readInputReceiptEvents(filename, thread, inputId)).toEqual([...appended])

  const direct = yield* ThreadStore.use((store) =>
    Effect.gen(function* () {
      expect(yield* store.read(thread)).toEqual([first, ...appended])

      return yield* store.append(thread, reply('next'.repeat(512)))
    }),
  ).pipe(Effect.provide(ThreadStore.sqlite(filename)))

  expect(db.query('SELECT count(output_zstd) FROM thread_events').values()).toEqual([[2]])

  yield* ThreadStore.use((store) =>
    Effect.gen(function* () {
      expect(yield* store.readForRun(thread)).toEqual([first, ...appended, direct])

      db.run(
        'UPDATE thread_events SET output_zstd = (SELECT output_zstd FROM thread_events WHERE sequence = 3) WHERE sequence = 4',
      )

      expect((yield* Effect.flip(store.read(thread))).operation).toBe('read')

      db.run('UPDATE thread_events SET output_zstd = NULL WHERE sequence = 4')

      expect((yield* Effect.flip(store.read(thread))).operation).toBe('read')
    }),
  ).pipe(
    Effect.provide(ThreadStore.sqlite(filename)),
    Effect.provide(threadDatabaseWorkers(filename)),
  )
})

test('migrates in place, reads both writers after reopening and rejects swapped or missing frames', () =>
  history.pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise))
