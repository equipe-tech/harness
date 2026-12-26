import { Database } from 'bun:sqlite'
import { beforeAll, expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import { Effect, FileSystem } from 'effect'

import { crashProcess } from './process-crash.test-utils.ts'
import { threadDatabaseWorkers } from './thread-database.ts'
import { readInputReceiptEvents, readOpenTaskRuns, ThreadStore } from './thread-store.ts'
import { completeCell, saveEarlierEvents, saveSharedBatch } from './writer-crash.fixture.ts'

const group = ['output', 'cell', 'rejected', 'input', 'opening']

const crash = (boundary: string, filename: string) =>
  crashProcess(join(import.meta.dir, 'writer-crash.fixture.ts'), filename, boundary)

const inspect = (filename: string) => {
  using db = new Database(filename)

  const tables = db
    .query<{ readonly name: string }, []>(
      "SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name",
    )
    .all()

  return {
    integrity: db.query('PRAGMA integrity_check').values(),
    schema: db.query('SELECT name, sql FROM sqlite_schema ORDER BY name').values(),
    rows: tables.map(({ name }) => [name, db.query(`SELECT * FROM "${name}"`).values()]),
  }
}

const savedEvents = (filename: string) => {
  using db = new Database(filename, { readonly: true })

  return db
    .query('SELECT thread_id, sequence, payload FROM thread_events ORDER BY thread_id, sequence')
    .values()
}

const savedReceipts = (filename: string) => {
  using db = new Database(filename, { readonly: true })

  return group.map((thread) =>
    db
      .query(
        'SELECT sequence, recorded_at FROM thread_events WHERE thread_id = ? ORDER BY sequence',
      )
      .values(thread),
  )
}

const workspaceTails = (filename: string) => {
  using db = new Database(filename, { readonly: true })

  return db
    .query('SELECT thread_id, last_sequence FROM thread_workspace_state ORDER BY thread_id')
    .values()
}

const projections = Effect.fnUntraced(function* (filename: string) {
  const store = yield* ThreadStore
  const output = ThreadId.make('output')
  const evidence = yield* store.evidence(output, yield* store.read(output))

  using db = new Database(filename, { readonly: true })

  return {
    output: evidence.flatMap((event) => (event._tag === 'ToolCallFinished' ? [event.outcome] : [])),
    values: db.query('SELECT thread_id, entries FROM thread_cell_values').values(),
    waits: db.query('SELECT thread_id, id, name, ready FROM background_waits').values(),
    changes: db
      .query('SELECT DISTINCT id FROM workspace_changes WHERE sequence > 4 ORDER BY id')
      .values(),
    tasks: yield* readOpenTaskRuns(filename),
    input: (yield* readInputReceiptEvents(
      filename,
      ThreadId.make('input'),
      InputId.make('input'),
    )).map(({ _tag, sequence }) => [_tag, sequence]),
  }
})

const reopen = <A, E>(filename: string, use: Effect.Effect<A, E, ThreadStore>) =>
  use.pipe(
    Effect.provide(ThreadStore.sqlite(filename)),
    Effect.provide(threadDatabaseWorkers(filename)),
  )

const beforeCommit = Effect.fnUntraced(function* (filename: string) {
  yield* reopen(filename, saveEarlierEvents)

  const earlier = inspect(filename)
  const crashed = yield* crash('BetweenEvents', filename)
  const reopened = inspect(filename)
  const missing = yield* reopen(filename, projections(filename))

  const retried = yield* Effect.gen(function* () {
    return {
      exits: yield* saveSharedBatch(filename),
      projections: yield* projections(filename),
    }
  }).pipe((retry) => reopen(filename, retry))

  return { earlier, crashed, missing, reopened, retried, events: savedEvents(filename) }
})

const beforeReply = Effect.fnUntraced(function* (filename: string) {
  yield* reopen(filename, saveEarlierEvents)

  const earlier = savedReceipts(filename)
  const crashed = yield* crash('BeforeReply', filename)
  const tails = workspaceTails(filename)
  const wal = yield* Effect.promise(() => Bun.file(filename + '-wal').stat())

  const saved = yield* reopen(
    filename,
    Effect.gen(function* () {
      return {
        projections: yield* projections(filename),
        repeated: (yield* Effect.exit(completeCell))._tag,
      }
    }),
  )

  return {
    crashed,
    tails,
    wal: wal.size,
    saved,
    events: savedEvents(filename),
    receipts: savedReceipts(filename).map((rows, index) => rows.slice(earlier[index]?.length)),
    integrity: inspect(filename).integrity,
  }
})

const beforeUpgradeCommit = Effect.fnUntraced(function* (filename: string) {
  {
    using db = new Database(filename)

    db.exec(`
      CREATE TABLE thread_events (thread_id TEXT, sequence INTEGER, payload TEXT, recorded_at INTEGER,
        PRIMARY KEY (thread_id, sequence)) WITHOUT ROWID;
      INSERT INTO thread_events VALUES
        ('closed', 1, '{"_tag":"TaskAsked"}', 7),
        ('closed', 2, '{"_tag":"RunEnded","runId":"run"}', 8),
        ('open', 1, '{"_tag":"TaskAsked"}', 9);
    `)
  }

  const earlier = inspect(filename)
  const crashed = yield* crash('BeforeUpgradeCommit', filename)
  const reopened = inspect(filename)

  const tasks = yield* reopen(
    filename,
    Effect.gen(function* () {
      const store = yield* ThreadStore

      const before = yield* readOpenTaskRuns(filename)

      yield* store.append(ThreadId.make('open'), { _tag: 'RunCancelled', runId: RunId.make('run') })

      return { before, after: yield* readOpenTaskRuns(filename) }
    }),
  )

  return { earlier, crashed, reopened, tasks, events: savedEvents(filename) }
})

const scenario = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.realPath(yield* fs.makeTempDirectoryScoped())

  return yield* Effect.all(
    {
      beforeCommit: beforeCommit(join(directory, 'commit.sqlite')),
      beforeReply: beforeReply(join(directory, 'reply.sqlite')),
      beforeUpgradeCommit: beforeUpgradeCommit(join(directory, 'upgrade.sqlite')),
    },
    { concurrency: 'unbounded' },
  )
})

let observed: Effect.Success<typeof scenario>

beforeAll(async () => {
  observed = await scenario.pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
}, 35_000)

const started = '{"_tag":"ToolCallStarted","runId":"run","toolCallId":"call"}'

const call = (path: string) =>
  `{"_tag":"ItemCompleted","runId":"run","responseId":"response","item":{"_tag":"ToolCall","toolCallId":"call","name":"work","arguments":{"path":"${path}"}}}`

const events = [
  ['cell', 1, '{"_tag":"CellStarted","runId":"run","cellId":"cell","toolCallId":"call"}'],
  ['cell', 2, '{"_tag":"CellEnded","runId":"run","cellId":"cell","status":"Completed"}'],
  [
    'input',
    1,
    '{"_tag":"InputQueued","inputId":"input","text":"Continue","delivery":"Interrupt","attachments":[],"mentions":[]}',
  ],
  [
    'input',
    2,
    '{"_tag":"TaskDelegated","runId":"run","toolCallId":"call","worker":"worker","task":"Check the result"}',
  ],
  [
    'input',
    3,
    '{"_tag":"CommandSessionOpened","runId":"run","sessionId":7,"background":{"id":7,"name":"Build","completion":"resume","status":"running","startedAt":1,"command":"make","lastLine":""}}',
  ],
  ['opening', 1, '{"_tag":"InputAccepted","inputId":"input","runId":"run"}'],
  ['opening', 2, call('opening')],
  ['opening', 3, started],
  ['output', 1, call('output')],
  ['output', 2, started],
  [
    'output',
    3,
    '{"_tag":"ToolCallFinished","runId":"run","toolCallId":"call","outcome":{"_tag":"Completed","content":"[Output truncated.]"}}',
  ],
]

const projected = {
  waits: [['input', 7, 'Build', 0]],
  changes: [['cell'], ['input'], ['opening'], ['output']],
  output: [{ _tag: 'Completed', content: 'complete output' }],
  values: [['cell', '[["key","1"]]']],
  tasks: [{ threadId: ThreadId.make('input'), sequence: 3 }],
  input: [['InputQueued', 1]],
}

test('a process killed between two events of a shared commit leaves only the earlier commits', () => {
  const { crashed, earlier, reopened, missing } = observed.beforeCommit

  expect(crashed).toEqual({ signal: 'SIGKILL', reports: [['wal', 'ItemCompleted', 10]] })
  expect(earlier.integrity).toEqual([['ok']])
  expect(reopened).toEqual(earlier)
  expect(missing).toEqual({ output: [], values: [], tasks: [], input: [], waits: [], changes: [] })
})

test('the next process can save the lost batch at the sequences it never used', () => {
  const { retried, events: saved } = observed.beforeCommit

  expect<unknown>(retried).toEqual({
    exits: ['Success', 'Success', 'Failure', 'Success', 'Success'],
    projections: projected,
  })

  expect(saved).toEqual(events)
})

test('a process killed after the commit but before its reply keeps every accepted member', () => {
  const { crashed, tails, wal, saved, receipts, integrity } = observed.beforeReply

  expect(crashed.signal).toBe('SIGKILL')

  expect(crashed.reports).toEqual([
    group,
    receipts.map((rows, index) => (index === 2 ? 'Rejected' : rows)),
  ])

  expect(wal).toBeGreaterThan(0)

  expect(tails).toEqual([
    ['cell', 2],
    ['input', 3],
    ['opening', 3],
    ['output', 3],
  ])

  expect(integrity).toEqual([['ok']])
  expect(observed.beforeReply.events).toEqual(events)
  expect<unknown>(saved).toEqual({ projections: projected, repeated: 'Failure' })
})

test('a process killed before an upgrade commits leaves the first release readable and upgradable', () => {
  const { crashed, earlier, reopened, tasks, events: saved } = observed.beforeUpgradeCommit

  expect(crashed).toEqual({ signal: 'SIGKILL', reports: ['BeforeUpgradeCommit'] })
  expect(reopened).toEqual(earlier)
  expect(tasks).toEqual({ before: [{ threadId: ThreadId.make('open'), sequence: 1 }], after: [] })

  expect(saved).toEqual([
    ['closed', 1, '{"_tag":"TaskAsked"}'],
    ['closed', 2, '{"_tag":"RunEnded","runId":"run"}'],
    ['open', 1, '{"_tag":"TaskAsked"}'],
    ['open', 2, '{"_tag":"RunCancelled","runId":"run"}'],
  ])
})
