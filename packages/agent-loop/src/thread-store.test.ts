import { Database } from 'bun:sqlite'
import { beforeAll, expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { InputId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Effect, FileSystem, Option } from 'effect'
import { TestClock } from 'effect/testing'

import { readInputReceiptEvents, readOpenTaskRuns, ThreadStore } from './thread-store.ts'

const id = ThreadId.make('old-thread')

const childSource = `
import { ThreadStore } from ${JSON.stringify(new URL('./thread-store.ts', import.meta.url).pathname)}
import { Effect } from 'effect'
process.send('ready')
await Bun.stdin.text()
const events = await Effect.runPromise(ThreadStore.use(store => store.read('${id}')).pipe(
  Effect.provide(ThreadStore.sqlite(Bun.argv[1]))
))
console.log(JSON.stringify(events.map(({ recordedAt }) => ({ recordedAt }))))
`

const openers = (filename: string) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      Array.from({ length: 4 }, () => {
        const ready = Promise.withResolvers<void>()

        const child = Bun.spawn([process.execPath, '--eval', childSource, filename], {
          stdin: 'pipe',
          stdout: 'pipe',
          stderr: 'inherit',
          ipc: () => ready.resolve(),
          onExit: () => ready.resolve(),
        })

        return { child, ready: ready.promise }
      }),
    ),
    (children) => Effect.sync(() => children.forEach(({ child }) => child.kill())),
  ).pipe(
    Effect.flatMap((children) =>
      Effect.promise(async () => {
        await Promise.all(children.map(({ ready }) => ready))

        return Promise.all(
          children.map(async ({ child }) => {
            await child.stdin.end()

            return { code: await child.exited, out: await child.stdout.text() }
          }),
        )
      }),
    ),
  )

const scenario = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-thread-store-' })
  const filename = join(directory, 'threads.sqlite')

  using db = new Database(filename)

  db.run(`CREATE TABLE thread_events (
    thread_id TEXT NOT NULL,
    sequence INTEGER NOT NULL CHECK (sequence > 0),
    payload TEXT NOT NULL,
    PRIMARY KEY (thread_id, sequence)
  ) WITHOUT ROWID`)

  db.run('INSERT INTO thread_events VALUES (?, ?, ?)', [
    id,
    1,
    JSON.stringify({
      _tag: 'InputQueued',
      inputId: InputId.make('old-input'),
      text: 'Legacy input.',
      delivery: 'Interrupt',
    }),
  ])

  const opened = yield* openers(filename)
  const store = ThreadStore.sqlite(filename)

  yield* TestClock.setTime(1_800_000_000_000)

  const appended = yield* ThreadStore.use((events) =>
    events.append(id, { _tag: 'RunEnded', runId: RunId.make('new-run') }),
  ).pipe(Effect.provide(store))

  yield* TestClock.adjust('1 second')

  const saved = yield* ThreadStore.use((events) => events.read(id)).pipe(Effect.provide(store))

  return { opened, appended, saved }
}).pipe(
  Effect.scoped,
  Effect.provide([BunFileSystem.layer, TestClock.layer()]),
  Effect.timeout('30 seconds'),
)

let result: Effect.Success<typeof scenario>

beforeAll(async () => {
  result = await Effect.runPromise(scenario)
})

test('four concurrent processes open an old thread and read an unknown event time', () => {
  expect(result.opened).toEqual(
    Array.from({ length: 4 }, () => ({ code: 0, out: '[{"recordedAt":null}]\n' })),
  )
})

const createLegacyEvents = (db: Database) => {
  db.run(`CREATE TABLE thread_events (
      thread_id TEXT NOT NULL,
      sequence INTEGER NOT NULL CHECK (sequence > 0),
      payload TEXT NOT NULL,
      recorded_at INTEGER,
      PRIMARY KEY (thread_id, sequence)
    ) WITHOUT ROWID`)

  db.run(`CREATE INDEX thread_events_account_binding ON thread_events (thread_id, sequence)
      WHERE CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag') = 'ProviderAccountBound'
        AND json_type(payload, '$.account') = 'text' AND json_extract(payload, '$.account') <> '' END`)

  db.run(`CREATE INDEX thread_events_worker_progress ON thread_events (thread_id, sequence)
      WHERE CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag')
        IN ('TaskDelegated', 'WorkerMessaged', 'TaskAsked', 'TaskFinished', 'QuestionAsked',
          'RunEnded', 'RunCancelled', 'RunPaused') END`)

  db.run(`CREATE INDEX thread_events_lifecycle ON thread_events (thread_id, sequence)
      WHERE CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag')
        IN ('InputAccepted', 'QuestionAsked', 'QuestionAnswered', 'TaskDelegated', 'WorkerMessaged',
          'TaskAsked', 'TaskFinished', 'RunPaused', 'RunCancelled', 'RunEnded') ELSE 1 END`)
}

test('worker recovery upgrades old indexes to cover background reads before the next write', async () => {
  const result = await Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-task-index-' })
    const filename = join(directory, 'threads.sqlite')
    using db = new Database(filename)

    createLegacyEvents(db)

    db.run(`INSERT INTO thread_events VALUES
      ('open', 1, '{"_tag":"TaskDelegated","runId":"run","toolCallId":"call","worker":"worker","task":"Read"}', 100),
      ('open', 2, '{"_tag":"InputWithdrawn","inputId":"other"}', 101),
      ('closed', 1, '{"_tag":"TaskFinished","runId":"run","toolCallId":"call"}', 102),
      ('closed', 2, '{"_tag":"RunEnded","runId":"run"}', 103)`)

    const open = yield* readOpenTaskRuns(filename)
    const columns = db.query('SELECT name FROM pragma_index_info(?) ORDER BY seqno')

    return {
      open,
      progress: columns.values('thread_events_worker_progress').flat(),
      lifecycle: columns.values('thread_events_lifecycle').flat(),
      activity: columns.values('thread_events_activity_time').flat(),
    }
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise)

  expect(result).toEqual({
    open: [{ threadId: ThreadId.make('open'), sequence: 2 }],
    progress: ['thread_id', 'sequence', null, 'payload'],
    lifecycle: ['thread_id', 'sequence', 'recorded_at', 'payload'],
    activity: [],
  })
})

test('a missing thread id rolls back activity index retirement until the event is repaired', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const filename = join(yield* fs.makeTempDirectoryScoped(), 'threads.sqlite')
    using db = new Database(filename)

    db.run(`CREATE TABLE thread_events (
      thread_id TEXT, sequence INTEGER, payload TEXT, recorded_at INTEGER, PRIMARY KEY (thread_id, sequence)
    )`)

    const index =
      'CREATE INDEX thread_events_activity_time ON thread_events (thread_id, sequence, recorded_at)'

    db.run(index)

    db.run(`INSERT INTO thread_events VALUES
      ('a', 1, '{"_tag":"InputWithdrawn","inputId":"first"}', 300),
      (NULL, 8, '{"_tag":"InputWithdrawn","inputId":"second"}', 100),
      ('ab', 2, '{"_tag":"InputWithdrawn","inputId":"third"}', 200)`)

    const open = Effect.asVoid(ThreadStore).pipe(Effect.provide(ThreadStore.sqlite(filename)))

    const activity = db.query(
      "SELECT name FROM sqlite_schema WHERE name = 'thread_events_activity_time'",
    )

    expect((yield* Effect.flip(open)).operation).toBe('open')
    expect(activity.values()).toEqual([['thread_events_activity_time']])

    db.run("UPDATE thread_events SET thread_id = 'a' WHERE thread_id IS NULL")

    yield* open

    expect(activity.values()).toEqual([])

    expect(
      db
        .query(
          'SELECT thread_id, last_sequence, last_activity_at FROM thread_workspace_state ORDER BY thread_id',
        )
        .values(),
    ).toEqual([
      ['a', 8, 100],
      ['ab', 2, 200],
    ])

    db.run(index)

    yield* open

    expect(activity.values()).toEqual([['thread_events_activity_time']])
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise))

test('worker recovery reads a legacy read-only database without installing a projection', async () => {
  const result = await Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-readonly-tasks-' })
    const filename = join(directory, 'threads.sqlite')
    using db = new Database(filename)

    createLegacyEvents(db)

    db.run(`INSERT INTO thread_events VALUES
      ('open', 1, '{"_tag":"TaskFinished"}', 100),
      ('open', 2, 'not json', 101),
      ('closed', 1, '{"_tag":"TaskAsked"}', 102),
      ('closed', 2, '{"_tag":"RunCancelled"}', 103)`)

    const open = yield* readOpenTaskRuns(`file:${filename}?mode=ro`)

    return { open, projection: db.query("PRAGMA table_info('thread_open_task_runs')").all() }
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise)

  expect(result).toEqual({
    open: [{ threadId: ThreadId.make('open'), sequence: 2 }],
    projection: [],
  })
})

test('looks up an accepted input on first opening a database without the receipt index', async () => {
  const events = await Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-old-receipts-' })
    const filename = join(directory, 'threads.sqlite')
    using db = new Database(filename)

    createLegacyEvents(db)

    db.run(
      `INSERT INTO thread_events VALUES
      (?, 1, '{"_tag":"InputQueued","inputId":"saved","text":"Review","delivery":"Interrupt"}', 100),
      (?, 2, '{"_tag":"InputAccepted","inputId":"saved","runId":"original"}', 101)`,
      [id, id],
    )

    return yield* readInputReceiptEvents(filename, id, InputId.make('saved'))
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise)

  expect(events).toMatchObject([
    { _tag: 'InputQueued', inputId: 'saved', sequence: 1, text: 'Review', recordedAt: 100 },
    { _tag: 'InputAccepted', inputId: 'saved', sequence: 2, runId: 'original', recordedAt: 101 },
  ])
})

test('isolates each input receipt and includes an answer result only while it ends the thread', async () => {
  const receipts = await Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-receipts-' })
    const filename = join(directory, 'threads.sqlite')
    const worker = ThreadId.make('worker')
    const inputId = InputId.make('shared')
    const runId = RunId.make('run')
    const toolCallId = ToolCallId.make('question')

    const read = (thread: ThreadId) =>
      readInputReceiptEvents(filename, thread, inputId).pipe(
        Effect.map((events) => events.map(({ sequence, _tag }) => [sequence, _tag])),
      )

    return yield* ThreadStore.use((store) =>
      Effect.gen(function* () {
        yield* store.appendBatch(id, [
          {
            _tag: 'InputQueued',
            inputId,
            text: 'Start',
            delivery: 'Interrupt',
            attachments: [],
            mentions: [],
          },
          { _tag: 'InputWithdrawn', inputId: InputId.make('unrelated') },
          { _tag: 'InputAccepted', inputId, runId },
        ])

        const missing = yield* readInputReceiptEvents(filename, id, InputId.make('other'))

        yield* store.appendBatch(worker, [
          { _tag: 'InputAccepted', inputId: InputId.make('task'), runId },
          { _tag: 'QuestionAnswered', inputId, runId, toolCallId, text: 'Yes' },
          {
            _tag: 'ToolCallFinished',
            runId,
            toolCallId,
            outcome: { _tag: 'Completed', content: 'Yes' },
          },
        ])

        const waiting = yield* read(worker)

        yield* store.append(worker, { _tag: 'RunEnded', runId })

        return { missing, waiting, finished: yield* read(worker), original: yield* read(id) }
      }),
    ).pipe(Effect.provide(ThreadStore.sqlite(filename)))
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise)

  expect(receipts).toEqual({
    missing: [],
    waiting: [
      [2, 'QuestionAnswered'],
      [3, 'ToolCallFinished'],
    ],
    finished: [[2, 'QuestionAnswered']],
    original: [
      [1, 'InputQueued'],
      [3, 'InputAccepted'],
    ],
  })
})

test('checks saved assistant references in one thread without replaying unrelated events', async () => {
  const references = await Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-references-' })
    const filename = join(directory, 'threads.sqlite')
    const other = ThreadId.make('other')
    const path = '/tmp/final report.pdf'
    const encoded = '/tmp/final%20report.pdf'

    const item = {
      _tag: 'ItemCompleted',
      runId: RunId.make('run'),
      responseId: ResponseId.make('reply'),
    } as const

    const matches = (text: string) => text === path || text === encoded

    const lookup = (thread: ThreadId) =>
      ThreadStore.savedAssistantReference(filename, thread, [path, encoded], matches).pipe(
        Effect.map(Option.map((reference) => reference.recordedAt)),
        Effect.map(Option.getOrUndefined),
      )

    yield* TestClock.setTime(100)

    yield* ThreadStore.use((store) =>
      Effect.gen(function* () {
        yield* store.append(other, { ...item, item: { _tag: 'AssistantText', text: path } })

        yield* store.appendBatch(id, [
          { ...item, item: { _tag: 'Reasoning', text: path } },
          { ...item, item: { _tag: 'AssistantText', text: `${path}.bak` } },
        ])
      }),
    ).pipe(Effect.provide(ThreadStore.sqlite(filename)))

    using db = new Database(filename)

    db.run('DROP INDEX thread_events_assistant_text')

    db.run(
      `INSERT INTO thread_events (thread_id, sequence, payload)
       VALUES (?, 3, ?), (?, 4, ?)`,
      [
        id,
        JSON.stringify({
          ...item,
          _tag: 'UnknownEvent',
          item: { _tag: 'AssistantText', text: path },
        }),
        id,
        JSON.stringify({ _tag: 'ItemCompleted', item: { _tag: 'AssistantText', text: path } }),
      ],
    )

    const before = yield* lookup(id)

    yield* ThreadStore.use((store) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(200)

        yield* store.append(id, { ...item, item: { _tag: 'AssistantText', text: path } })

        yield* TestClock.setTime(300)

        yield* store.append(id, { ...item, item: { _tag: 'AssistantText', text: encoded } })

        yield* TestClock.setTime(400)

        yield* store.append(id, {
          ...item,
          item: { _tag: 'AssistantText', text: `${encoded}.bak` },
        })
      }),
    ).pipe(Effect.provide(ThreadStore.sqlite(filename)))

    return {
      before,
      encoded: yield* lookup(id),
      literal: yield* lookup(other),
      unrelated: yield* ThreadStore.savedAssistantReference(
        filename,
        id,
        ['/tmp/other.pdf'],
        matches,
      ).pipe(Effect.map(Option.isSome)),
    }
  }).pipe(
    Effect.scoped,
    Effect.provide([BunFileSystem.layer, TestClock.layer()]),
    Effect.runPromise,
  )

  expect(references).toEqual({ before: undefined, encoded: 300, literal: 100, unrelated: false })
})

test('reads an up-to-date thread while another connection holds the write lock', async () => {
  const saved = await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-thread-store-' })
      const filename = join(directory, 'threads.sqlite')
      const store = ThreadStore.sqlite(filename)

      yield* TestClock.setTime(1_800_000_000_000)

      yield* ThreadStore.use((events) =>
        events.append(id, { _tag: 'RunEnded', runId: RunId.make('finished-run') }),
      ).pipe(Effect.provide(store))

      using writer = new Database(filename)

      writer.run('BEGIN IMMEDIATE')

      return yield* ThreadStore.use((events) => events.read(id)).pipe(Effect.provide(store))
    }).pipe(
      Effect.scoped,
      Effect.provide([BunFileSystem.layer, TestClock.layer()]),
      Effect.timeout('30 seconds'),
    ),
  )

  expect(saved).toEqual([
    {
      _tag: 'RunEnded',
      runId: RunId.make('finished-run'),
      sequence: 1,
      recordedAt: 1_800_000_000_000,
    },
  ])
})

test('stores the Effect clock time when appending an event', () => {
  expect(result.appended).toMatchObject({ sequence: 2, recordedAt: 1_800_000_000_000 })

  expect(result.saved).toEqual([
    {
      _tag: 'InputQueued',
      inputId: InputId.make('old-input'),
      text: 'Legacy input.',
      delivery: 'Interrupt',
      attachments: [],
      mentions: [],
      sequence: 1,
      recordedAt: null,
    },
    { _tag: 'RunEnded', runId: RunId.make('new-run'), sequence: 2, recordedAt: 1_800_000_000_000 },
  ])
})
