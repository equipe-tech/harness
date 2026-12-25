import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { CellId, InputId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { AttachmentId } from '@harness/contracts/input-attachment'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Deferred, Effect, Fiber, FileSystem, Queue } from 'effect'
import { Statement } from 'effect/sql'

import { threadDatabaseWorkers } from './thread-database.ts'
import { inaccessible, ThreadStore } from './thread-store.ts'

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

test('broad local searches follow a new event and a revision', () =>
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

        const search = lookup(store, 'today')

        expect((yield* search).counts).toEqual({ assistant: 300, user: 0, tool: 0 })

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

const repeated = (count: number, event: ThreadEventData) =>
  Array.from({ length: count }, () => event)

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

test('a common word in a log above the text budget returns its best matches', () =>
  isolated((store) =>
    Effect.gen(function* () {
      const long = answer(`tide ${'sand '.repeat(12_000)}`)

      yield* store.appendBatch(id, [
        ...repeated(140, long),
        answer('tide tide tide'),
        answer('tide and a few other words'),
        ...repeated(140, long),
      ])

      const page = yield* store.searchLog(id, { search: 'tide', limit: 3 }, () => [])

      expect(positions(page)).toEqual([141, 142, 282])
      expect(page.events[0]?.text).toBe('tide tide tide')
      expect(page.counts).toEqual({ user: 0, assistant: 282, tool: 0 })
      expect(page.more).toBe(true)
    }),
  ))

test('ranks by word use and length within the thread, whatever other threads contain', () =>
  isolated((store) =>
    Effect.gen(function* () {
      yield* store.appendBatch(id, [
        answer('harbor harbor harbor'),
        answer('harbor lantern'),
        answer('harbor harbor and many other plain words follow in this longer line'),
        ...repeated(300, answer('harbor with some plain words')),
        answer('नमस्ते दुनिया'),
        answer('नम दुनिया स्ते'),
      ])

      const search = (words: string) =>
        store.searchLog(id, { search: words, limit: 4 }, () => []).pipe(Effect.map(positions))

      expect(yield* search('harbor')).toEqual([1, 2, 303, 302])
      expect(yield* search('Harbor lantern')).toEqual([2, 1, 303, 302])
      expect(yield* search('नमस्ते')).toEqual([304])

      yield* store.appendBatch(foreign, repeated(600, answer('lantern lantern')))

      expect(positions(yield* lookup(store, 'lantern', foreign))).toEqual([600, 599, 598, 597, 596])
      expect(yield* search('Harbor lantern')).toEqual([2, 1, 303, 302])
    }),
  ))

test('a referenced thread yields only what its access allows, after a local search indexed all of it', () =>
  isolated((store) =>
    Effect.gen(function* () {
      const image = {
        id: AttachmentId.make('b'.repeat(64)),
        name: 'anchor-secret.png',
        mediaType: 'image/png' as const,
        size: 1,
        sha256: 'b'.repeat(64),
      }

      yield* store.appendBatch(id, [
        ...accepted('first', 'anchor by the pier'),
        { ...input, text: 'anchor never accepted' },
        ...repeated(300, answer('anchor anchor')),
        { ...input, inputId: InputId.make('photo'), text: 'See photo', attachments: [image] },
        { _tag: 'InputAccepted', inputId: InputId.make('photo'), runId },
      ])

      expect(positions(yield* lookup(store, 'secret'))).toEqual([304])
      expect((yield* lookup(store, 'anchor')).counts).toEqual({ user: 2, assistant: 300, tool: 0 })

      const shared = (mode: 'user' | 'all', search: string) =>
        store.searchLog(
          id,
          { search },
          () => [],
          () => Effect.succeed(mode),
        )

      const user = yield* shared('user', 'anchor')

      expect(positions(user)).toEqual([1])
      expect(user.counts).toEqual({ user: 2, assistant: 0, tool: 0 })
      expect((yield* shared('user', 'secret')).events).toEqual([])
      expect((yield* shared('all', 'secret')).events).toEqual([])
      expect(positions(yield* shared('all', 'pier'))).toEqual([1])

      const refused = yield* Effect.flip(
        store.searchLog(
          id,
          { search: 'anchor' },
          () => [],
          () => Effect.fail(inaccessible()),
        ),
      )

      expect(refused.message).toBe('Referenced thread is unavailable for this request.')
    }),
  ))

test('opening a database whose index lacks word positions rebuilds it on the next search', () =>
  Effect.gen(function* () {
    const filename = yield* storage

    const standalone = <A, E>(program: Effect.Effect<A, E, ThreadStore>) =>
      program.pipe(Effect.provide(ThreadStore.sqlite(filename)))

    yield* standalone(ThreadStore.use((store) => store.append(id, answer('Windward forecast'))))

    using db = new Database(filename)

    for (const table of ['words', 'terms', 'records', 'state']) {
      db.run(`DROP TABLE thread_search_${table}`)
    }

    db.run(`CREATE TABLE thread_search_state (thread_id TEXT PRIMARY KEY, format INTEGER NOT NULL,
      revision INTEGER NOT NULL, schema_version INTEGER NOT NULL, through INTEGER NOT NULL,
      records INTEGER NOT NULL, token TEXT NOT NULL) WITHOUT ROWID`)

    db.run(`CREATE TABLE thread_search_records (id INTEGER PRIMARY KEY, thread_id TEXT NOT NULL,
      sequence INTEGER NOT NULL, source TEXT NOT NULL, recorded_at INTEGER, run_id TEXT, tool TEXT,
      files TEXT, reference INTEGER, checksum TEXT NOT NULL, signals INTEGER NOT NULL,
      UNIQUE(thread_id,sequence))`)

    db.run(`CREATE VIRTUAL TABLE thread_search_terms USING fts5(scope, body, content='',
      contentless_delete=1, detail=column, tokenize='unicode61 remove_diacritics 2')`)

    db.run("INSERT INTO thread_search_state VALUES ('source', 3, 0, 1, 1, 1, 'old')")

    db.run(`INSERT INTO thread_search_records
      VALUES (1, 'source', 1, 'assistant', 1, 'trip', NULL, NULL, NULL, 'old', 0)`)

    db.run("INSERT INTO thread_search_terms(rowid, scope, body) VALUES (1, 'old', 'windward')")

    const indexed = () => [
      db.query('SELECT thread_id FROM thread_search_state').values(),
      db.query('SELECT sequence FROM thread_search_records').values(),
      db
        .query("SELECT rowid FROM thread_search_terms WHERE thread_search_terms MATCH 'windward'")
        .values(),
    ]

    expect(indexed()).toEqual([[['source']], [[1]], [[1]]])

    yield* standalone(
      Effect.gen(function* () {
        const store = yield* ThreadStore

        expect(indexed()).toEqual([[], [], []])

        yield* store.append(id, answer('Windward windward'))

        expect(positions(yield* lookup(store, 'windward'))).toEqual([2, 1])

        expect(db.query('SELECT through,records FROM thread_search_state').all()).toEqual([
          { through: 2, records: 2 },
        ])
      }),
    )
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise))

test.each([
  { size: 'one token', word: 'tide', order: [1, 2] },
  { size: 'several tokens', word: 'नमस्ते', order: [2, 1] },
])(
  'a hidden attachment name never changes a referenced search for a word of $size',
  ({ word, order }) =>
    isolated((store) =>
      Effect.gen(function* () {
        const search = Effect.fnUntraced(function* (thread: ThreadId, name: string) {
          const attachments = [
            {
              id: AttachmentId.make('c'.repeat(64)),
              name,
              mediaType: 'image/png' as const,
              size: 1,
              sha256: 'c'.repeat(64),
            },
          ]

          yield* store.appendBatch(thread, [
            answer(word),
            answer(`${word} ${word} ${word} ${'plain '.repeat(7)}`),
            { ...input, inputId: InputId.make('photo'), text: 'filler '.repeat(200), attachments },
            { _tag: 'InputAccepted', inputId: InputId.make('photo'), runId },
          ])

          const pages = yield* Effect.forEach([1, 2, 5], (limit) =>
            store.searchLog(
              thread,
              { search: word, limit },
              () => [],
              () => Effect.succeed('all'),
            ),
          )

          return pages.map((page) => ({ ...page, events: positions(page) }))
        })

        const counts = { user: 1, assistant: 2, tool: 0 }

        const pages = [
          { counts, events: order.slice(0, 1), more: true },
          { counts, events: order, more: false },
          { counts, events: order, more: false },
        ]

        expect(yield* search(id, `${word}.png`)).toMatchObject(pages)
        expect(yield* search(foreign, 'other.png')).toMatchObject(pages)
      }),
    ),
)

test('a word of several tokens ranks against the whole searched log', () =>
  isolated((store) =>
    Effect.gen(function* () {
      yield* store.appendBatch(id, [
        answer('नमस्ते'),
        answer(`नमस्ते नमस्ते नमस्ते ${'plain '.repeat(7)}`),
        answer('filler '.repeat(200)),
      ])

      expect(positions(yield* lookup(store, 'नमस्ते'))).toEqual([2, 1])
    }),
  ))

test('a saved word that its event lacks rebuilds the index once and shows the real match', () =>
  isolated((store, db) =>
    Effect.gen(function* () {
      yield* store.appendBatch(id, [answer('tide by the old pier'), answer('sand')])

      db.run('CREATE TABLE discarded_indexes (thread_id TEXT)')

      db.run(`CREATE TRIGGER discard AFTER DELETE ON thread_search_state
        BEGIN INSERT INTO discarded_indexes VALUES (OLD.thread_id); END`)

      const search = store
        .searchLog(id, { search: 'tide', limit: 1 }, () => [])
        .pipe(Effect.map(positions))

      expect(yield* search).toEqual([1])

      const [row] = db.query('SELECT id FROM thread_search_records WHERE sequence=2').values()
      const [rowid] = row ?? []

      db.run(`DELETE FROM thread_search_terms WHERE rowid=${rowid}`)

      db.run(`INSERT INTO thread_search_terms(rowid, scope, body)
        VALUES (${rowid}, 't${Bun.hash.xxHash64(id).toString(16)}', 'tide')`)

      expect(yield* search).toEqual([1])
      expect(yield* search).toEqual([1])
      expect(db.query('SELECT * FROM discarded_indexes').values()).toEqual([[id]])
    }),
  ))

test('counts every word of a record past the 127-word boundary', () =>
  isolated((store, db) =>
    Effect.gen(function* () {
      yield* store.appendBatch(id, [answer('tide'), answer(`tide ${'sand '.repeat(127)}`)])

      const page = yield* store.searchLog(id, { search: 'tide', limit: 1 }, () => [])

      expect(positions(page)).toEqual([1])
      expect(page.more).toBe(true)

      expect(
        db.query('SELECT sequence,words FROM thread_search_records ORDER BY sequence').values(),
      ).toEqual([
        [1, 1],
        [2, 128],
      ])
    }),
  ))

test('damage to an omitted match rebuilds the index only when a search returns that match', () =>
  isolated((store, db) =>
    Effect.gen(function* () {
      yield* store.appendBatch(id, [answer('tide offshore'), answer('tide'), answer('tide')])

      const search = (word: string) => store.searchLog(id, { search: word, limit: 1 }, () => [])

      yield* search('tide')

      db.run("UPDATE thread_search_records SET checksum='damaged' WHERE sequence=1")

      const damaged = () =>
        db.query("SELECT sequence FROM thread_search_records WHERE checksum='damaged'").values()

      const page = yield* search('tide')

      expect(positions(page)).toEqual([3])
      expect(page.more).toBe(true)
      expect(damaged()).toEqual([[1]])
      expect(positions(yield* search('offshore'))).toEqual([1])
      expect(damaged()).toEqual([])
    }),
  ))

test('two searches ranking at once leave a reader free for other reads', () =>
  isolated((store) =>
    Effect.gen(function* () {
      const ranking = yield* Queue.unbounded<string>()
      const resume = yield* Deferred.make<void>()

      yield* store.appendBatch(id, [answer('tide'), answer('sand')])

      yield* lookup(store, 'tide')

      const search = (word: string) =>
        lookup(store, word).pipe(
          Effect.map(positions),
          Effect.provideService(Statement.CurrentTransformer, (statement) =>
            statement.compile()[0].includes('frequencies AS MATERIALIZED')
              ? Queue.offer(ranking, word).pipe(
                  Effect.andThen(Deferred.await(resume)),
                  Effect.as(statement),
                )
              : Effect.succeed(statement),
          ),
          Effect.forkChild({ startImmediately: true }),
        )

      const first = yield* search('tide')

      expect(yield* Queue.take(ranking)).toBe('tide')

      const second = yield* search('sand')

      const listing = yield* store
        .searchLog(id, {}, () => [])
        .pipe(
          Effect.tap(() => Queue.offer(ranking, 'listing')),
          Effect.forkChild({ startImmediately: true }),
        )

      const next = yield* Queue.take(ranking)

      yield* Deferred.succeed(resume, undefined)

      expect(next).toBe('listing')
      expect(positions(yield* Fiber.join(listing))).toEqual([2, 1])
      expect(yield* Fiber.join(first)).toEqual([1])
      expect(yield* Fiber.join(second)).toEqual([2])
    }),
  ))
