import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { SqliteClient } from '@effect/sql-sqlite-bun'
import { CellId, InputId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { Deferred, Effect, Fiber, FileSystem } from 'effect'
import { SqlClient, Statement } from 'effect/sql'

import { installHistoryRevisions } from './history-revisions.ts'
import { selectColdHistory } from './run-checkpoint.ts'
import { serverDatabase, threadDatabaseWorkers } from './thread-database.ts'
import { makeThreadHistoryCache } from './thread-history-cache.ts'
import { pendingInput, submittedInput } from './thread-projections.ts'
import { recallEvents } from './thread-recall.ts'
import { ThreadStore } from './thread-store.ts'

const thread = ThreadId.make('checkpoint')
const pending = InputId.make('pending')
const accepted = InputId.make('receipt')
const previous = RunId.make('previous')
const current = RunId.make('current')
const responseId = ResponseId.make('response')

const input = (inputId: InputId, text: string): ThreadEventData => ({
  _tag: 'InputQueued',
  inputId,
  text,
  delivery: 'Interrupt',
  attachments: [],
  mentions: [],
})

const history: ReadonlyArray<ThreadEventData> = [
  input(pending, 'Keep'),
  input(accepted, 'Original request'),
  { _tag: 'InputAccepted', runId: previous, inputId: accepted },
  {
    _tag: 'ItemCompleted',
    runId: previous,
    responseId,
    item: { _tag: 'AssistantText', text: 'Done' },
  },
  { _tag: 'RunEnded', runId: previous },
  input(InputId.make('later'), 'Continue'),
  { _tag: 'InputAccepted', runId: current, inputId: InputId.make('later') },
  {
    _tag: 'HistoryCompacted',
    runId: current,
    firstKept: 6,
    reason: 'Trigger',
    summary: 'Done',
    dropped: 0,
    excerpts: [],
  },
  { _tag: 'RunEnded', runId: current },
]

const sequences = (events: ReadonlyArray<ThreadEvent>) => events.map(({ sequence }) => sequence)

const withStore = <A, E>(database: string, effect: Effect.Effect<A, E, ThreadStore>) =>
  effect.pipe(
    Effect.provide(ThreadStore.sqlite(database)),
    Effect.provide(threadDatabaseWorkers(database)),
  )

const cellId = CellId.make('cell')
const script = ToolCallId.make('script')
const nested = ToolCallId.make('inside')

const call = (name: string): ThreadEventData => ({
  _tag: 'ItemCompleted',
  runId: previous,
  responseId: ResponseId.make('script-response'),
  item: { _tag: 'ToolCall', toolCallId: script, name, arguments: 'read("notes")' },
})

const inside = (name: string): ThreadEventData => ({
  _tag: 'ToolCallStarted',
  runId: previous,
  toolCallId: nested,
  nested: { cellId, line: 1, name, arguments: 'notes' },
})

const archivedCalls: ReadonlyArray<ThreadEventData> = [
  ...history.slice(0, 3),
  call('exec'),
  { _tag: 'ToolCallStarted', runId: previous, toolCallId: script },
  { _tag: 'CellStarted', runId: previous, cellId, toolCallId: script },
  inside('read'),
  {
    _tag: 'ToolCallFinished',
    runId: previous,
    toolCallId: nested,
    nested: { cellId, line: 1 },
    outcome: { _tag: 'Completed', content: 'Result'.repeat(256) },
  },
  { _tag: 'CellEnded', runId: previous, cellId, status: 'Completed' },
  {
    _tag: 'ToolCallFinished',
    runId: previous,
    toolCallId: script,
    outcome: { _tag: 'Completed', content: 'Result' },
  },
  ...history.slice(3, 7),
  {
    _tag: 'HistoryCompacted',
    runId: current,
    firstKept: 14,
    reason: 'Trigger',
    summary: 'Notes',
    dropped: 0,
    excerpts: [],
  },
  { _tag: 'RunEnded', runId: current },
]

test('recalls archived tool arguments across restart and respects later calls and edits', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const database = join(yield* fs.makeTempDirectoryScoped(), 'thread.sqlite')

    yield* withStore(
      database,
      Effect.gen(function* () {
        const store = yield* ThreadStore

        yield* store.appendBatch(thread, [
          ...archivedCalls.slice(0, -1),
          {
            _tag: 'ToolCallFinished',
            runId: current,
            toolCallId: ToolCallId.make('active'),
            outcome: { _tag: 'Completed', content: 'Restored'.repeat(256) },
          },
          { _tag: 'RunEnded', runId: current },
        ])

        yield* store.readForRun(thread)

        yield* store.append(thread, input(InputId.make('next'), 'Next'))
      }),
    )

    yield* withStore(
      database,
      Effect.gen(function* () {
        const store = yield* ThreadStore
        const server = yield* serverDatabase(database)

        if (!server) {
          return yield* Effect.die('Expected the server database')
        }

        const recall = (sequence: number) =>
          store
            .readForSequence(thread, sequence)
            .pipe(Effect.flatMap((events) => Effect.fromResult(recallEvents(events, { sequence }))))

        expect(
          yield* server.reader`SELECT sequence FROM thread_events WHERE output_zstd IS NOT NULL`,
        ).toEqual([{ sequence: 8 }, { sequence: 16 }])

        const restored = yield* store.readForRun(thread)

        expect(restored.find(({ sequence }) => sequence === 16)).toMatchObject({
          toolCallId: 'active',
          outcome: { content: 'Restored'.repeat(256) },
        })

        expect(yield* server.history.peek(thread)).toBeUndefined()

        expect(yield* recall(8)).toContain(
          'Arguments:\nnotes\n\nOutcome: completed\n\n' + 'Result'.repeat(256),
        )

        expect(yield* recall(10)).toContain('Arguments:\nread("notes")')
        expect(yield* server.history.peek(thread)).toBeUndefined()

        yield* store.append(thread, inside('recall'))

        expect((yield* Effect.flip(recall(8))).message).toBe('Event 8 has no text to recall.')

        yield* server.writer.sql`
          UPDATE thread_events SET payload = ${JSON.stringify(call('recall'))}
          WHERE thread_id = ${thread} AND sequence = 11
        `

        expect((yield* Effect.flip(recall(10))).message).toBe('Event 10 has no text to recall.')
      }),
    )
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise))

test('a restarted server reads pending work and new events without loading the complete prefix', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const database = join(yield* fs.makeTempDirectoryScoped(), 'thread.sqlite')

    yield* withStore(
      database,
      Effect.gen(function* () {
        const store = yield* ThreadStore

        yield* store.appendBatch(thread, history)

        expect(sequences(yield* store.readForRun(thread))).toEqual([1, 6, 7, 8, 9])

        yield* store.append(thread, input(InputId.make('new'), 'Next'))
      }),
    )

    yield* withStore(
      database,
      Effect.gen(function* () {
        const store = yield* ThreadStore
        const server = yield* serverDatabase(database)
        const active = yield* store.readForRun(thread)

        expect(sequences(active)).toEqual([1, 6, 7, 8, 9, 10])
        expect(pendingInput(active).map(({ text }) => text)).toEqual(['Keep', 'Next'])
        expect(server).toBeDefined()
        expect(server && (yield* server.history.peek(thread))).toBeUndefined()
        expect(sequences(yield* store.read(thread))).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
      }),
    )
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise))

test('the interrupt receipt is available while another transaction holds the checkpoint writer', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const database = join(yield* fs.makeTempDirectoryScoped(), 'thread.sqlite')

    yield* withStore(
      database,
      Effect.gen(function* () {
        const store = yield* ThreadStore
        const server = yield* serverDatabase(database)

        if (!server) {
          throw new Error('Missing server database')
        }

        yield* store.appendBatch(thread, history)

        yield* store.readForRun(thread)

        const append = yield* Effect.forkChild(
          store.append(thread, input(InputId.make('interrupt'), 'Stop')),
          { startImmediately: true },
        )

        const received = yield* server.writer.sql.withTransaction(
          Effect.sync(() => append.pollUnsafe() !== undefined),
        )

        expect((yield* Fiber.join(append)).sequence).toBe(10)
        expect(received).toBe(true)
      }),
    )
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise))

const memory = SqliteClient.layer({ filename: ':memory:' })

const prepareHistory = Effect.fnUntraced(function* (events: ReadonlyArray<ThreadEventData>) {
  const sql = yield* SqlClient.SqlClient

  yield* sql`CREATE TABLE thread_events (
    thread_id TEXT, sequence INTEGER, payload TEXT, recorded_at INTEGER, output_zstd BLOB,
    PRIMARY KEY(thread_id, sequence)
  ) WITHOUT ROWID`

  yield* sql`CREATE TABLE thread_history_revisions (
    thread_id TEXT PRIMARY KEY, revision INTEGER NOT NULL
  ) WITHOUT ROWID`

  yield* sql`INSERT INTO thread_history_revisions VALUES (${thread}, 7)`

  yield* installHistoryRevisions(sql)

  const insert = (sequence: number, event: ThreadEventData) =>
    sql`INSERT INTO thread_events (thread_id, sequence, payload, recorded_at) VALUES (${thread}, ${sequence}, ${JSON.stringify(event)}, 1)`

  yield* Effect.forEach(events, (event, index) => insert(index + 1, event))

  const cache = yield* makeThreadHistoryCache(sql)

  yield* cache.readForRun(thread)

  yield* cache.checkpoint(sql, thread)

  return { sql, insert, open: makeThreadHistoryCache(sql), cache }
})

const prepare = prepareHistory(history)

const repeatedCalls = (runId: RunId) =>
  archivedCalls.slice(3, 10).map((event): ThreadEventData => {
    if (event._tag === 'ToolCallFinished') {
      return { ...event, runId, outcome: { _tag: 'Completed', content: 'x'.repeat(4096) } }
    }

    return 'runId' in event ? { ...event, runId } : event
  })

test('a checkpoint keeps the indexed reply available when only one copy fits', () =>
  Effect.gen(function* () {
    const { sql } = yield* prepareHistory([
      ...history.slice(0, 8),
      ...repeatedCalls(current),
      ...history.slice(8),
    ])

    const cache = yield* makeThreadHistoryCache(sql, 7000)

    yield* cache.readForRun(thread)

    const sources = yield* cache.readForSequence(thread, 13)

    expect(sources?.find((event) => event.sequence === 13)).toMatchObject({
      toolCallId: nested,
      outcome: { content: 'x'.repeat(4096) },
    })
  }).pipe(Effect.scoped, Effect.provide(memory), Effect.runPromise))

test('a cut releases the savings from replies that left the active history', () =>
  Effect.gen(function* () {
    const { sql, insert } = yield* prepareHistory([
      ...archivedCalls.slice(0, 3),
      ...repeatedCalls(previous),
    ])

    const cache = yield* makeThreadHistoryCache(sql, 7000)

    yield* cache.readForRun(thread)

    expect(yield* cache.peek(thread)).toHaveLength(10)

    yield* Effect.forEach(archivedCalls.slice(10), (event, index) => insert(11 + index, event))

    yield* insert(17, input(InputId.make('large'), 'z'.repeat(8000)))

    expect(sequences(yield* cache.readForRun(thread))).toEqual([1, 13, 14, 15, 16, 17])
    expect(yield* cache.readForSequence(thread, 8)).toBeUndefined()
  }).pipe(Effect.scoped, Effect.provide(memory), Effect.runPromise))

test('a restored format 1 checkpoint requires full history for archived arguments', () =>
  Effect.gen(function* () {
    const { sql, open } = yield* prepareHistory(archivedCalls)

    const [legacy] = yield* sql<{ readonly text: string }>`
      SELECT json_set(json_remove(checkpoint, '$.toolSources'), '$.format', 1) AS text
      FROM thread_history_revisions WHERE thread_id = ${thread}
    `

    if (!legacy?.text) {
      return yield* Effect.die('Expected a saved checkpoint')
    }

    const checksum = Bun.hash.wyhash(legacy.text, Bun.hash.wyhash(thread)).toString(16)

    yield* sql`UPDATE thread_history_revisions SET checkpoint = ${legacy.text}, checksum = ${checksum}
      WHERE thread_id = ${thread}`

    const reader = yield* open

    expect(sequences(yield* reader.readForRun(thread))).not.toContain(4)
    expect(yield* reader.peek(thread)).toBeUndefined()
    expect(yield* reader.readForSequence(thread, 10)).toBeUndefined()

    const full = yield* reader.read(thread)
    const result = yield* Effect.fromResult(recallEvents(full, { sequence: 10 }))

    expect(result).toContain('Arguments:\nread("notes")\n\nOutcome: completed\n\nResult')
  }).pipe(Effect.scoped, Effect.provide(memory), Effect.runPromise))

test('a complete prefix supplies tool sources until the saved revision changes', () =>
  Effect.gen(function* () {
    const { cache, sql } = yield* prepareHistory(archivedCalls)
    const saved = yield* cache.read(thread)
    const reused = yield* cache.readForSequence(thread, 8)

    expect(saved[7]?._tag).toBe('ToolCallFinished')
    expect(reused?.find(({ sequence }) => sequence === 8)).toBe(saved[7])

    yield* sql`UPDATE thread_events SET payload = ${JSON.stringify(inside('recall'))} WHERE sequence = 7`

    expect(yield* cache.readForSequence(thread, 8)).toBeUndefined()
  }).pipe(Effect.scoped, Effect.provide(memory), Effect.runPromise))

test('indexed tool recall loads only the requested call and its cell dependencies', () =>
  Effect.gen(function* () {
    const { open, insert, cache } = yield* prepareHistory(archivedCalls)
    const reader = yield* open

    yield* reader.readForRun(thread)

    yield* insert(17, {
      _tag: 'ToolCallStarted',
      runId: previous,
      toolCallId: nested,
      nested: { cellId: CellId.make('other'), line: 1, name: 'recall', arguments: 'other' },
    })

    const inner = yield* reader.readForSequence(thread, 8)
    const outer = yield* reader.readForSequence(thread, 10)

    expect(inner?.map(({ sequence }) => sequence)).toEqual([7, 8])
    expect(outer?.map(({ sequence }) => sequence)).toEqual([4, 6, 10])

    yield* insert(18, inside('recall'))

    const changed = yield* cache.readForSequence(thread, 8)

    expect(changed?.map(({ sequence }) => sequence)).toEqual([7, 8, 18])
  }).pipe(Effect.scoped, Effect.provide(memory), Effect.runPromise))

test('an oversized tail requires a full read before showing a tool result', () =>
  Effect.gen(function* () {
    const { insert, open } = yield* prepareHistory(archivedCalls)
    const reader = yield* open

    yield* reader.readForRun(thread)

    const later = Array.from({ length: 128 }, (_, index) =>
      input(InputId.make(`late-${index}`), 'Next'),
    )

    yield* Effect.forEach([...later, inside('recall')], (event, index) =>
      insert(archivedCalls.length + index + 1, event),
    )

    expect(yield* reader.readForSequence(thread, 8)).toBeUndefined()

    const events = yield* reader.read(thread)
    const failure = yield* Effect.flip(Effect.fromResult(recallEvents(events, { sequence: 8 })))

    expect(failure.message).toBe('Event 8 has no text to recall.')
  }).pipe(Effect.scoped, Effect.provide(memory), Effect.runPromise))

test('a wait in a later run still hides nested recall across a group boundary', () =>
  Effect.gen(function* () {
    const next = RunId.make('next')
    const wait = ToolCallId.make('collect')

    const messages = Array.from({ length: 29 }, (_, index): ThreadEventData => ({
      _tag: 'ItemCompleted',
      runId: previous,
      responseId: ResponseId.make(`message-${index}`),
      item: { _tag: 'AssistantText', text: 'Working' },
    }))

    const { open } = yield* prepareHistory([
      ...archivedCalls.slice(0, 5),
      ...messages,
      { _tag: 'CellStarted', runId: previous, cellId, toolCallId: script },
      inside('recall'),
      ...archivedCalls.slice(7, 14),
      {
        _tag: 'ItemCompleted',
        runId: current,
        responseId: ResponseId.make('wait-response'),
        item: { _tag: 'ToolCall', toolCallId: wait, name: 'wait', arguments: { cell_id: cellId } },
      },
      { _tag: 'ToolCallStarted', runId: current, toolCallId: wait },
      {
        _tag: 'ToolCallFinished',
        runId: current,
        toolCallId: wait,
        outcome: { _tag: 'Completed', content: 'echo' },
      },
      { _tag: 'RunEnded', runId: current },
      {
        _tag: 'HistoryCompacted',
        runId: next,
        firstKept: 48,
        reason: 'Trigger',
        summary: 'Collected',
        dropped: 0,
        excerpts: [],
      },
    ])

    const reader = yield* open

    yield* reader.readForRun(thread)

    const recall = Effect.fnUntraced(function* (sequence: number) {
      const sources = yield* reader.readForSequence(thread, sequence)

      if (!sources) {
        return yield* Effect.die('Expected indexed tool sources')
      }

      return yield* Effect.flip(Effect.fromResult(recallEvents(sources, { sequence })))
    })

    expect((yield* recall(39)).message).toBe('Event 39 has no text to recall.')
    expect((yield* recall(46)).message).toBe('Event 46 has no text to recall.')
  }).pipe(Effect.scoped, Effect.provide(memory), Effect.runPromise))

test('a burst queues at most 64 distinct checkpoints and drains them on shutdown', () =>
  Effect.gen(function* () {
    const { sql, open } = yield* prepare
    const cache = yield* open
    const ids = Array.from({ length: 65 }, (_, i) => ThreadId.make(`burst-${i}`))

    yield* sql`INSERT INTO thread_events (thread_id, sequence, payload, recorded_at)
      SELECT value, sequence, payload, recorded_at FROM thread_events, json_each(${JSON.stringify(ids)})
      WHERE thread_id = ${thread} ORDER BY value, sequence`

    yield* Effect.forEach(ids, (id) => cache.readForRun(id), { discard: true })

    yield* Effect.scoped(
      Effect.gen(function* () {
        const schedule = yield* cache.startCheckpointWriter(sql)

        for (const id of ids) {
          schedule(id)

          schedule(id)
        }
      }),
    )

    expect(
      yield* sql`SELECT COUNT(checkpoint) AS saved FROM thread_history_revisions
        WHERE thread_id != ${thread}`,
    ).toEqual([{ saved: 64 }])
  }).pipe(Effect.scoped, Effect.provide(memory), Effect.runPromise))

test('retries, older followers and late references recover events before the checkpoint', () =>
  Effect.gen(function* () {
    const { sql, insert, open } = yield* prepare

    const [row] =
      yield* sql`SELECT revision, checkpoint IS NOT NULL AS saved FROM thread_history_revisions`

    expect(row).toEqual({ revision: 7, saved: 1 })

    const follow = yield* open

    expect(sequences(yield* follow.readForFollow(thread, 5))).toEqual([1, 6, 7, 8, 9])
    expect(yield* follow.peek(thread)).toBeUndefined()

    expect(sequences(yield* (yield* open).readForFollow(thread, 4))).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9,
    ])

    const retry = yield* (yield* open).readForRun(thread, accepted)

    expect(submittedInput(retry, accepted)?.text).toBe('Original request')

    yield* insert(10, { _tag: 'RunCancelled', runId: previous })

    const reopened = yield* open

    expect(sequences(yield* reopened.readForRun(thread))).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
  }).pipe(Effect.scoped, Effect.provide(memory), Effect.runPromise))

test('a late checkpoint from before a rewrite preserves the newer cold read', () =>
  Effect.gen(function* () {
    const { sql, open } = yield* prepare

    yield* sql`UPDATE thread_history_revisions SET checkpoint = NULL, checksum = NULL`

    const stale = yield* open

    yield* stale.readForRun(thread)

    yield* sql`UPDATE thread_events SET payload = ${JSON.stringify(input(pending, 'Edited'))}
      WHERE thread_id = ${thread} AND sequence = 1`

    const fresh = yield* open

    yield* fresh.readForRun(thread)

    yield* fresh.checkpoint(sql, thread)

    yield* stale.checkpoint(sql, thread)

    const restored = yield* open
    const events = yield* restored.readForRun(thread)

    expect(pendingInput(events).map(({ text }) => text)).toEqual(['Edited'])
    expect(yield* restored.peek(thread)).toBeUndefined()
  }).pipe(Effect.scoped, Effect.provide(memory), Effect.runPromise))

test('a cold retry after a second checkpoint recovers the first input receipt', () =>
  Effect.gen(function* () {
    const { sql, insert, open } = yield* prepare
    const runId = RunId.make('latest')
    const inputId = InputId.make('next')

    yield* insert(10, input(inputId, 'Again'))

    yield* insert(11, { _tag: 'InputAccepted', runId, inputId })

    yield* insert(12, {
      _tag: 'HistoryCompacted',
      runId,
      firstKept: 10,
      reason: 'Trigger',
      summary: 'Earlier work',
      dropped: 0,
      excerpts: [],
    })

    yield* insert(13, { _tag: 'RunEnded', runId })

    const active = yield* open

    expect(sequences(yield* active.readForRun(thread))).toEqual([1, 10, 11, 12, 13])
    expect(yield* active.peek(thread)).toBeUndefined()

    yield* active.checkpoint(sql, thread)

    expect(
      yield* sql`SELECT json_extract(checkpoint, '$.cut.firstKept') AS kept FROM thread_history_revisions`,
    ).toEqual([{ kept: 10 }])

    const retry = yield* (yield* open).readForRun(thread, accepted)

    expect(submittedInput(retry, accepted)).toMatchObject({ sequence: 2, text: 'Original request' })
  }).pipe(Effect.scoped, Effect.provide(memory), Effect.runPromise))

test('an intervening rewrite invalidates an index already selected by a reader', () =>
  Effect.gen(function* () {
    const { sql, open } = yield* prepare
    const cache = yield* open
    let changed = false

    const events = yield* cache.readForRun(thread).pipe(
      Effect.provideService(Statement.CurrentTransformer, (statement) =>
        Effect.gen(function* () {
          if (!changed && statement.compile()[0].includes('json_each')) {
            changed = true

            yield* sql`UPDATE thread_events SET payload = ${JSON.stringify(input(InputId.make('replacement'), 'Changed'))}
              WHERE thread_id = ${thread} AND sequence = 2`.pipe(Effect.orDie)
          }

          return statement
        }),
      ),
    )

    expect(pendingInput(events).map(({ text }) => text)).toEqual(['Keep', 'Changed'])

    expect(yield* sql`SELECT revision, checkpoint, checksum FROM thread_history_revisions`).toEqual(
      [{ revision: 9, checkpoint: null, checksum: null }],
    )
  }).pipe(Effect.scoped, Effect.provide(memory), Effect.runPromise))

test('a malformed checksum stays in SQLite when selecting the cold history', () =>
  Effect.gen(function* () {
    const { sql } = yield* prepare

    for (const checksum of ['a'.repeat(17), 'é'.repeat(9), new Uint8Array([49])]) {
      yield* sql`UPDATE thread_history_revisions SET checksum = ${checksum}`

      const rows = yield* selectColdHistory(sql, thread)

      expect(rows.map(({ sequence }) => sequence)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9])
    }
  }).pipe(Effect.scoped, Effect.provide(memory), Effect.runPromise))

test('an invalid index falls back to validated events and exposes bad saved payloads', () =>
  Effect.gen(function* () {
    const { sql, open } = yield* prepare

    yield* sql`UPDATE thread_history_revisions SET checksum = 'damaged'`

    const cache = yield* open

    yield* cache.watch(thread)

    expect(sequences(yield* cache.readForRun(thread))).toEqual([1, 6, 7, 8, 9])
    expect(yield* cache.peek(thread)).toHaveLength(9)

    yield* sql`UPDATE thread_events SET payload = 'null' WHERE sequence = 4`

    expect((yield* Effect.flip((yield* open).readForRun(thread)))._tag).toBe('SchemaError')
  }).pipe(Effect.scoped, Effect.provide(memory), Effect.runPromise))

test('concurrent saves share a single attempt and interruption permits a later retry', () =>
  Effect.gen(function* () {
    const { sql, open } = yield* prepare
    const started = yield* Deferred.make<void>()

    yield* sql`UPDATE thread_history_revisions SET checkpoint = NULL, checksum = NULL`

    const active = yield* open

    yield* active.readForRun(thread)

    const save = active.checkpoint(sql, thread)

    const held = yield* Effect.forkChild(
      save.pipe(
        Effect.provideService(Statement.CurrentTransformer, () =>
          Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
        ),
      ),
    )

    yield* Deferred.await(started)

    yield* save

    expect(yield* sql`SELECT checkpoint FROM thread_history_revisions`).toEqual([
      { checkpoint: null },
    ])

    yield* Fiber.interrupt(held)

    yield* save

    expect(
      yield* sql`SELECT checkpoint IS NOT NULL AS saved FROM thread_history_revisions`,
    ).toEqual([{ saved: 1 }])
  }).pipe(Effect.scoped, Effect.provide(memory), Effect.runPromise))

test('a failed or suppressed save can retry the same checkpoint without a new cut', () =>
  Effect.gen(function* () {
    const { sql, open } = yield* prepare

    yield* sql`CREATE TRIGGER busy_checkpoint BEFORE UPDATE OF checkpoint ON thread_history_revisions
      WHEN OLD.checksum = 'busy' BEGIN SELECT RAISE(ABORT, 'busy'); END`

    yield* sql`CREATE TRIGGER skip_checkpoint BEFORE UPDATE OF checkpoint ON thread_history_revisions
      WHEN OLD.checksum = 'skip' BEGIN SELECT RAISE(IGNORE); END`

    yield* sql`UPDATE thread_history_revisions SET checkpoint = NULL, checksum = 'busy'`

    const active = yield* open

    yield* active.readForRun(thread)

    yield* active.checkpoint(sql, thread)

    yield* sql`UPDATE thread_history_revisions SET checksum = 'skip'`

    yield* active.checkpoint(sql, thread)

    expect(yield* sql`SELECT checkpoint FROM thread_history_revisions`).toEqual([
      { checkpoint: null },
    ])

    yield* sql`UPDATE thread_history_revisions SET checksum = NULL`

    yield* active.checkpoint(sql, thread)

    const restored = yield* open

    expect(sequences(yield* restored.readForRun(thread))).toEqual([1, 6, 7, 8, 9])
    expect(yield* restored.peek(thread)).toBeUndefined()
  }).pipe(Effect.scoped, Effect.provide(memory), Effect.runPromise))

test('an unavailable checkpoint never blocks a read or changes the revision of saved events', () =>
  Effect.gen(function* () {
    const { sql, open } = yield* prepare
    const reader = yield* open

    yield* reader.read(ThreadId.make('empty'))

    yield* sql`CREATE TRIGGER reject_checkpoint BEFORE UPDATE OF checkpoint ON thread_history_revisions
      BEGIN SELECT RAISE(ABORT, 'checkpoint unavailable'); END`

    const active = yield* open

    expect(sequences(yield* active.readForRun(thread))).toEqual([1, 6, 7, 8, 9])

    yield* active.checkpoint(sql, thread)

    expect(yield* sql`SELECT revision FROM thread_history_revisions`).toEqual([{ revision: 7 }])

    yield* sql`ALTER TABLE thread_history_revisions RENAME COLUMN checkpoint TO legacy_checkpoint`

    expect(sequences(yield* reader.readForRun(thread))).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9])
  }).pipe(Effect.scoped, Effect.provide(memory), Effect.runPromise))
