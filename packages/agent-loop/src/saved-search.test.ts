import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { CellId, InputId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { AttachmentId } from '@harness/contracts/input-attachment'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Deferred, Effect, Fiber, FileSystem } from 'effect'
import { Statement } from 'effect/sql'

import { threadDatabaseWorkers } from './thread-database.ts'
import { ThreadStore } from './thread-store.ts'

const id = ThreadId.make('source')
const foreign = ThreadId.make('foreign')
const runId = RunId.make('trip')
const inputId = InputId.make('unconfirmed')

const input: ThreadEventData = {
  _tag: 'InputQueued',
  inputId,
  text: 'Windward island',
  delivery: 'Interrupt',
  attachments: [],
  mentions: [],
}

const answer = (text: string): ThreadEventData => ({
  _tag: 'ItemCompleted',
  runId,
  responseId: ResponseId.make('r'),
  item: { _tag: 'AssistantText', text },
})

const lookup = (store: ThreadStore['Service'], search: string, thread = id) =>
  store.searchLog(thread, { search }, () => [])

const open = <A, E>(filename: string, program: Effect.Effect<A, E, ThreadStore>) =>
  program.pipe(
    Effect.provide(ThreadStore.sqlite(filename)),
    Effect.provide(threadDatabaseWorkers(filename)),
  )

test('ranked search resumes after restart, indexes a late acceptance once and isolates concurrent threads', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const filename = join(yield* fs.makeTempDirectoryScoped(), 'search.sqlite')

    yield* open(
      filename,
      Effect.gen(function* () {
        const store = yield* ThreadStore

        yield* store.appendBatch(id, [input, answer('Windward forecast')])

        yield* store.append(foreign, answer('Windward private weather'))

        using db = new Database(filename)

        expect(db.query('SELECT * FROM thread_search_state').all()).toEqual([])

        expect((yield* lookup(store, 'windward')).events.map((event) => event.sequence)).toEqual([
          2,
        ])

        expect(db.query('SELECT through,records FROM thread_search_state').all()).toEqual([
          { through: 2, records: 1 },
        ])
      }),
    )

    yield* open(
      filename,
      Effect.gen(function* () {
        const store = yield* ThreadStore

        yield* store.append(id, { _tag: 'InputAccepted', inputId, runId })

        const answers = yield* Effect.all(
          [lookup(store, 'windward'), lookup(store, 'windward', foreign), lookup(store, 'island')],
          { concurrency: 'unbounded' },
        )

        expect(answers.map((page) => page.events.map((event) => event.text))).toEqual([
          ['Windward forecast', 'Windward island'],
          ['Windward private weather'],
          ['Windward island'],
        ])

        using db = new Database(filename)

        expect(
          db
            .query('SELECT sequence FROM thread_search_records WHERE thread_id = ? ORDER BY id')
            .values(id),
        ).toEqual([[2], [1]])

        expect(
          db.query('SELECT through,records FROM thread_search_state ORDER BY thread_id').all(),
        ).toEqual([
          { through: 1, records: 1 },
          { through: 3, records: 2 },
        ])

        db.run('UPDATE thread_events SET payload=? WHERE thread_id=? AND sequence=2', [
          JSON.stringify(answer('Updated sailing plan')),
          id,
        ])

        expect((yield* lookup(store, 'forecast')).events).toEqual([])

        expect((yield* lookup(store, 'sailing')).events).toMatchObject([
          { sequence: 2, text: 'Updated sailing plan' },
        ])

        expect((yield* lookup(store, 'private')).events).toEqual([])
      }),
    )
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise))

test('keeps arguments and consumes delayed receipts across the search page boundary', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const filename = join(yield* fs.makeTempDirectoryScoped(), 'pages.sqlite')

    yield* open(
      filename,
      Effect.gen(function* () {
        const store = yield* ThreadStore
        const toolCallId = ToolCallId.make('booking')
        const pending: ThreadEventData = { _tag: 'ToolCallStarted', runId, toolCallId }

        yield* store.appendBatch(id, [
          input,
          {
            _tag: 'ItemCompleted',
            runId,
            responseId: ResponseId.make('r'),
            item: {
              _tag: 'ToolCall',
              toolCallId,
              name: 'read',
              arguments: { path: 'Seaside.txt' },
            },
          },
          ...Array.from({ length: 511 }, () => pending),
          { _tag: 'InputAccepted', inputId, runId },
          {
            _tag: 'ToolCallFinished',
            runId,
            toolCallId,
            outcome: { _tag: 'Completed', content: 'Confirmed' },
          },
        ])

        const found = yield* lookup(store, 'seaside')

        expect(found.counts).toEqual({ user: 1, assistant: 0, tool: 1 })
        expect(found.events).toMatchObject([{ sequence: 515, label: 'tool result of read' }])
        expect((yield* lookup(store, 'windward')).events).toMatchObject([{ sequence: 1 }])

        using db = new Database(filename)

        expect(db.query('SELECT through,records FROM thread_search_state').get()).toEqual({
          through: 515,
          records: 2,
        })
      }),
    )
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise))

test('broad local searches reuse the same ranking corpus until a new event or revision changes it', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const filename = join(yield* fs.makeTempDirectoryScoped(), 'broad.sqlite')

    yield* open(
      filename,
      Effect.gen(function* () {
        const store = yield* ThreadStore

        yield* store.appendBatch(
          id,
          Array.from({ length: 300 }, () => answer('Forecast today')),
        )

        expect((yield* lookup(store, 'forecast')).events.map((entry) => entry.sequence)).toEqual([
          300, 299, 298, 297, 296,
        ])

        let reads = 0

        const search = lookup(store, 'today').pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) => {
            if (statement.compile()[0].includes('e.payload')) {
              reads++
            }

            return Effect.succeed(statement)
          }),
        )

        expect((yield* search).counts).toEqual({ assistant: 300, user: 0, tool: 0 })
        expect(reads).toBe(0)

        yield* store.append(id, answer('Forecast today'))

        expect((yield* search).events[0]?.sequence).toBe(301)

        using db = new Database(filename)

        db.run('UPDATE thread_events SET payload=? WHERE sequence=301', [
          JSON.stringify(answer('Earlier news')),
        ])

        expect((yield* search).events[0]?.sequence).toBe(300)

        expect(
          (yield* store.searchLog(id, { search: 'today', through: 2 }, () => [])).events.map(
            ({ sequence }) => sequence,
          ),
        ).toEqual([2, 1])
      }),
    )
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise))

test('matches above the text budget keep the index and leave listings and narrower searches available', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const filename = join(yield* fs.makeTempDirectoryScoped(), 'oversized.sqlite')

    yield* open(
      filename,
      Effect.gen(function* () {
        const store = yield* ThreadStore

        for (const call of ['first', 'second', 'third']) {
          yield* store.append(
            id,
            {
              _tag: 'ToolCallFinished',
              runId,
              toolCallId: ToolCallId.make(call),
              outcome: {
                _tag: 'Completed',
                content: '[Output truncated. Could not save the full output.]',
              },
            },
            { bytes: Buffer.from(`${call} quartz ${'a '.repeat(1_500_000)}`), partial: false },
          )
        }

        using db = new Database(filename)

        db.run('CREATE TABLE discarded_indexes (thread_id TEXT)')

        db.run(`CREATE TRIGGER discard AFTER DELETE ON thread_search_state
          BEGIN INSERT INTO discarded_indexes VALUES (OLD.thread_id); END`)

        expect((yield* Effect.flip(lookup(store, 'quartz'))).message).toBe(
          'Log exceeds the index budget. Narrow from, through or source.',
        )

        expect(db.query('SELECT * FROM discarded_indexes').all()).toEqual([])

        expect((yield* store.searchLog(id, {}, () => [])).counts).toEqual({
          user: 0,
          assistant: 0,
          tool: 3,
        })

        expect(
          (yield* store.searchLog(id, { search: 'quartz', from: 3 }, () => [])).events.map(
            ({ sequence }) => sequence,
          ),
        ).toEqual([3])
      }),
    )
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise))

const storage = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem

  return join(yield* fs.makeTempDirectoryScoped(), 'search.sqlite')
})

const isolated = <A, E>(
  program: (store: ThreadStore['Service'], db: Database) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const filename = yield* storage

    return yield* open(
      filename,
      Effect.gen(function* () {
        const store = yield* ThreadStore
        using db = new Database(filename)

        return yield* program(store, db)
      }),
    )
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise)

const accepted = (call: string, text: string): ReadonlyArray<ThreadEventData> => [
  { ...input, inputId: InputId.make(call), text },
  { _tag: 'InputAccepted', inputId: InputId.make(call), runId: RunId.make(call) },
]

const positions = (page: { readonly events: ReadonlyArray<{ readonly sequence: number }> }) =>
  page.events.map(({ sequence }) => sequence)

test('an image from a cell that called recall is found without rebuilding the index', () =>
  isolated((store, db) =>
    Effect.gen(function* () {
      const cellId = CellId.make('1')
      const wait = ToolCallId.make('wait')

      yield* store.appendBatch(id, [
        { _tag: 'CellStarted', runId, cellId, toolCallId: ToolCallId.make('exec') },
        {
          _tag: 'ToolCallStarted',
          runId,
          toolCallId: ToolCallId.make('nested'),
          nested: { cellId, name: 'recall', arguments: {}, line: 1 },
        },
        {
          _tag: 'ItemCompleted',
          runId,
          responseId: ResponseId.make('r'),
          item: { _tag: 'ToolCall', toolCallId: wait, name: 'wait', arguments: { cell_id: '1' } },
        },
        {
          _tag: 'ToolCallFinished',
          runId,
          toolCallId: wait,
          outcome: { _tag: 'Completed', content: 'Hidden echo' },
          cellDelivery: {
            status: 'Collected',
            cellId,
            images: [
              {
                id: AttachmentId.make('a'.repeat(64)),
                name: 'harbor.png',
                mediaType: 'image/png',
                size: 1,
                sha256: 'a'.repeat(64),
              },
            ],
          },
        },
      ])

      db.run('CREATE TABLE discarded_indexes (thread_id TEXT)')

      db.run(`CREATE TRIGGER discard AFTER DELETE ON thread_search_state
        BEGIN INSERT INTO discarded_indexes VALUES (OLD.thread_id); END`)

      expect(positions(yield* lookup(store, 'harbor'))).toEqual([4])
      expect(positions(yield* lookup(store, 'echo'))).toEqual([])
      expect(db.query('SELECT * FROM discarded_indexes').all()).toEqual([])
    }),
  ))

test('a related message outside the interval selects its run without reading the whole thread', () =>
  isolated((store, db) =>
    Effect.gen(function* () {
      yield* store.appendBatch(id, [
        ...accepted('trip', 'Book the ferry'),
        answer('Ferry booked'),
        ...accepted('other', 'Check the weather'),
      ])

      db.run(
        `WITH RECURSIVE n(i) AS (SELECT 6 UNION ALL SELECT i + 1 FROM n WHERE i < 16400)
        INSERT INTO thread_events (thread_id, sequence, payload) SELECT ?, i, ? FROM n`,
        [id, JSON.stringify(answer('Filler'))],
      )

      const listing = { relatedTo: 1, from: 3, through: 5 }

      expect(positions(yield* store.searchLog(id, listing, () => []))).toEqual([3])

      expect(positions(yield* store.searchLog(id, { ...listing, relatedTo: 4 }, () => []))).toEqual(
        [4],
      )
    }),
  ))

test('a locator that disagrees with its event is rebuilt instead of matching a filter', () =>
  isolated((store, db) =>
    Effect.gen(function* () {
      yield* store.appendBatch(id, [
        {
          _tag: 'ItemCompleted',
          runId,
          responseId: ResponseId.make('r'),
          item: {
            _tag: 'ToolCall',
            toolCallId: ToolCallId.make('call'),
            name: 'read',
            arguments: { path: 'Seaside.txt' },
          },
        },
        {
          _tag: 'ToolCallFinished',
          runId,
          toolCallId: ToolCallId.make('call'),
          outcome: { _tag: 'Completed', content: 'Confirmed' },
        },
      ])

      const byTool = (tool: string) =>
        store.searchLog(id, { search: 'confirmed', tool }, () => []).pipe(Effect.map(positions))

      expect(yield* byTool('read')).toEqual([2])

      db.run("UPDATE thread_search_records SET tool = 'bash'")

      expect(yield* byTool('bash')).toEqual([])
      expect(yield* byTool('read')).toEqual([2])
    }),
  ))

test('deleting a thread removes search records that lost their cursor', () =>
  isolated((store, db) =>
    Effect.gen(function* () {
      yield* store.append(id, answer('Windward forecast'))

      yield* lookup(store, 'windward')

      db.run('DROP TRIGGER forget_search_index')

      db.run('DELETE FROM thread_search_state')

      expect(db.query('SELECT sequence FROM thread_search_records').values()).toEqual([[1]])

      db.run('DELETE FROM thread_events')

      expect(db.query('SELECT sequence FROM thread_search_records').values()).toEqual([])

      expect(
        db
          .query("SELECT rowid FROM thread_search_terms WHERE thread_search_terms MATCH 'windward'")
          .values(),
      ).toEqual([])
    }),
  ))

const counting = <A, E, R>(effect: Effect.Effect<A, E, R>, fragment: string) =>
  Effect.gen(function* () {
    let count = 0

    const value = yield* effect.pipe(
      Effect.provideService(Statement.CurrentTransformer, (statement) => {
        if (statement.compile()[0].includes(fragment)) {
          count++
        }

        return Effect.succeed(statement)
      }),
    )

    return { value, count }
  })

test('building many pages counts the indexed records only on the first page', () =>
  isolated((store) =>
    Effect.gen(function* () {
      yield* store.appendBatch(
        id,
        Array.from({ length: 2000 }, () => answer('Forecast today')),
      )

      const { count, value } = yield* counting(
        lookup(store, 'forecast'),
        'COUNT(*) FROM thread_search_records r WHERE r.thread_id',
      )

      expect(value.counts).toEqual({ user: 0, assistant: 2000, tool: 0 })
      expect(count).toBeLessThan(5)
    }),
  ))

test('a filtered search keeps the ranking corpus of the whole thread', () =>
  isolated((store) =>
    Effect.gen(function* () {
      yield* store.appendBatch(
        id,
        Array.from({ length: 300 }, () => answer('Forecast today')),
      )

      yield* lookup(store, 'forecast')

      yield* store.searchLog(id, { search: 'forecast', through: 2 }, () => [])

      const { count, value } = yield* counting(lookup(store, 'today'), 'e.payload')

      expect(count).toBe(0)
      expect(positions(value)).toEqual([300, 299, 298, 297, 296])
    }),
  ))

test('reopening a database without search storage installs it and keeps the postings', () =>
  Effect.gen(function* () {
    const filename = yield* storage

    const standalone = <A, E>(program: Effect.Effect<A, E, ThreadStore>) =>
      program.pipe(Effect.provide(ThreadStore.sqlite(filename)))

    yield* standalone(ThreadStore.use((store) => store.append(id, answer('Windward forecast'))))

    using db = new Database(filename)

    db.run('DROP TRIGGER forget_search_index')

    db.run('DROP TABLE thread_search_state')

    yield* standalone(
      Effect.gen(function* () {
        expect(positions(yield* lookup(yield* ThreadStore, 'windward'))).toEqual([1])

        expect(db.query('SELECT through,records FROM thread_search_state').all()).toEqual([
          { through: 1, records: 1 },
        ])
      }),
    )
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise))

test('a wait receipt stays hidden when the recall of its cell is on the previous search page', () =>
  isolated((store, db) =>
    Effect.gen(function* () {
      const cellId = CellId.make('1')
      const wait = ToolCallId.make('wait')

      yield* store.appendBatch(id, [
        answer('Harbor plan'),
        { _tag: 'CellStarted', runId, cellId, toolCallId: ToolCallId.make('exec') },
        {
          _tag: 'ToolCallStarted',
          runId,
          toolCallId: ToolCallId.make('nested'),
          nested: { cellId, name: 'recall', arguments: {}, line: 1 },
        },
        ...Array.from({ length: 512 }, () => answer('Filler')),
        {
          _tag: 'ItemCompleted',
          runId,
          responseId: ResponseId.make('r'),
          item: { _tag: 'ToolCall', toolCallId: wait, name: 'wait', arguments: { cell_id: '1' } },
        },
        {
          _tag: 'ToolCallFinished',
          runId,
          toolCallId: wait,
          outcome: { _tag: 'Completed', content: 'Harbor plan' },
          cellDelivery: { status: 'Collected', cellId },
        },
      ])

      expect(positions(yield* lookup(store, 'harbor'))).toEqual([1])

      expect(
        db
          .query(
            `SELECT through, (SELECT COUNT(*) FROM thread_search_records WHERE source = 'tool')
            FROM thread_search_state`,
          )
          .values(),
      ).toEqual([[517, 0]])
    }),
  ))

test('a search that read an older page never replaces the cursor of a newer search', () =>
  isolated((store, db) =>
    Effect.gen(function* () {
      const paused = yield* Deferred.make<void>()
      const resume = yield* Deferred.make<void>()

      yield* store.append(id, answer('Windward forecast'))

      db.run('CREATE TABLE discarded_indexes (thread_id TEXT)')

      db.run(`CREATE TRIGGER discard AFTER DELETE ON thread_search_records
        BEGIN INSERT INTO discarded_indexes VALUES (OLD.thread_id); END`)

      const older = yield* lookup(store, 'windward').pipe(
        Effect.provideService(Statement.CurrentTransformer, (statement) =>
          statement.compile()[0].includes('SELECT MAX(sequence) AS through FROM')
            ? Deferred.succeed(paused, undefined).pipe(
                Effect.andThen(Deferred.await(resume)),
                Effect.as(statement),
              )
            : Effect.succeed(statement),
        ),
        Effect.forkChild,
      )

      yield* Deferred.await(paused)

      yield* store.append(id, answer('Windward update'))

      expect(positions(yield* lookup(store, 'windward'))).toEqual([2, 1])

      yield* Deferred.succeed(resume, undefined)

      expect(positions(yield* Fiber.join(older))).toEqual([2, 1])
      expect(db.query('SELECT * FROM discarded_indexes').all()).toEqual([])
    }),
  ))

test('a rejected cursor write still searches retained output within the requested bounds', () =>
  isolated((store, db) =>
    Effect.gen(function* () {
      for (const call of ['first', 'second']) {
        yield* store.append(
          id,
          {
            _tag: 'ToolCallFinished',
            runId,
            toolCallId: ToolCallId.make(call),
            outcome: {
              _tag: 'Completed',
              content: '[Output truncated. Could not save the full output.]',
            },
          },
          { bytes: Buffer.from(`${call} quartz sample`), partial: false },
        )
      }

      db.run(`CREATE TRIGGER reject BEFORE INSERT ON thread_search_state
        BEGIN SELECT RAISE(ABORT, 'Rejected'); END`)

      const page = yield* store.searchLog(id, { search: 'quartz', from: 2 }, () => [])

      expect(positions(page)).toEqual([2])
      expect(page.counts).toEqual({ user: 0, assistant: 0, tool: 1 })
      expect(db.query('SELECT * FROM thread_search_state').all()).toEqual([])
    }),
  ))
