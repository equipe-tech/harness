import { Database } from 'bun:sqlite'
import { beforeAll, expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { RunId, ThreadId } from '@harness/contracts/ids'
import { Effect, FileSystem } from 'effect'

import { loopLayer, scriptedProvider } from './agent-loop.fixture.ts'
import { AgentLoop } from './agent-loop.ts'
import { replacedTaskTriggers } from './open-task-runs.ts'
import { crashProcess } from './process-crash.test-utils.ts'
import { residentDatabaseWorkers } from './thread-database.ts'
import { readInputReceiptEvents, readOpenTaskRuns, ThreadStore } from './thread-store.ts'
import {
  completeCell,
  input,
  inputId,
  opening,
  saveEarlierEvents,
  saveSharedBatch,
  started,
} from './writer-crash.fixture.ts'

const group = ['output', 'cell', 'answer', 'guarded', 'waiting', 'coordinator', 'input', 'opening']

const crash = (boundary: string, filename: string) =>
  crashProcess(join(import.meta.dir, 'writer-crash.fixture.ts'), filename, boundary)

const inspect = (filename: string, readonly = false) => {
  using db = new Database(filename, { readonly })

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
  using db = new Database(filename)

  return db
    .query(
      "SELECT thread_id, sequence, json_extract(payload, '$._tag') FROM thread_events ORDER BY 1, 2",
    )
    .values()
}

const savedReceipts = (filename: string, readonly = false) => {
  using db = new Database(filename, { readonly })

  return group.map((thread) =>
    db
      .query('SELECT sequence, recorded_at FROM thread_events WHERE thread_id = ? ORDER BY 1')
      .values(thread),
  )
}

const journalTail = (filename: string) => {
  using db = new Database(filename)

  return (
    db.query<{ tail: number }, []>('SELECT max(sequence) AS tail FROM workspace_changes').get()
      ?.tail ?? 0
  )
}

const projections = (filename: string, after: number) => {
  using db = new Database(filename, { readonly: true })

  const values = (sql: string) => db.query(sql).values()

  return {
    integrity: values('PRAGMA integrity_check'),
    tails: values('SELECT thread_id, last_sequence FROM thread_workspace_state ORDER BY 1'),
    changes: db
      .query(
        "SELECT DISTINCT id FROM workspace_changes WHERE kind = 'Thread' AND sequence > ? ORDER BY id",
      )
      .values(after),
    outputs: values('SELECT thread_id, sequence FROM thread_output_refs'),
    cells: values('SELECT thread_id, entries FROM thread_cell_values'),
    waits: values('SELECT thread_id, id, name, ready FROM background_waits'),
    tasks: values('SELECT thread_id FROM thread_open_task_runs'),
  }
}

const reopen = <A, E>(filename: string, use: Effect.Effect<A, E, AgentLoop | ThreadStore>) =>
  use.pipe(
    Effect.provide(loopLayer(scriptedProvider([]).layer, [], filename)),
    Effect.provide(residentDatabaseWorkers(filename)),
  )

const resume = Effect.fnUntraced(function* (filename: string) {
  const store = yield* ThreadStore
  const loop = yield* AgentLoop
  const output = ThreadId.make('output')
  const evidence = yield* store.evidence(output, yield* store.read(output))

  const submit = (text: string) => loop.submit(input, text, 'Interrupt', inputId)

  yield* store.read(opening)

  yield* store.append(opening, started)

  return {
    output: evidence.flatMap((event) => (event._tag === 'ToolCallFinished' ? [event.outcome] : [])),
    completedAgain: yield* completeCell(store).pipe(
      Effect.match({ onSuccess: () => 'Accepted', onFailure: ({ operation }) => operation }),
    ),
    submitted: yield* submit('Continue'),
    conflict: yield* submit('Something else').pipe(
      Effect.match({ onSuccess: () => 'Accepted', onFailure: ({ _tag }) => _tag }),
    ),
    input: (yield* readInputReceiptEvents(filename, input, inputId)).map(({ _tag }) => _tag),
    opening: (yield* store.read(opening)).map(({ _tag }) => _tag),
  }
})

const beforeCommit = Effect.fnUntraced(function* (filename: string) {
  const earlier = inspect(filename)
  const after = journalTail(filename)
  const crashed = yield* crash('BeforeCommit', filename)
  const reopened = inspect(filename, true)

  const recovered = yield* reopen(
    filename,
    Effect.gen(function* () {
      return {
        input: yield* readInputReceiptEvents(filename, input, inputId),
        batch: yield* saveSharedBatch(filename),
        projections: projections(filename, after),
        resumed: yield* resume(filename),
      }
    }),
  )

  return { earlier, crashed, reopened, recovered, events: savedEvents(filename) }
})

const beforeReply = Effect.fnUntraced(function* (filename: string) {
  const earlier = savedReceipts(filename)
  const after = journalTail(filename)
  const crashed = yield* crash('BeforeReply', filename)
  const wal = yield* Effect.promise(() => Bun.file(filename + '-wal').stat())
  const saved = projections(filename, after)
  const sequences = journalSequences(filename, after)

  const receipts = savedReceipts(filename, true).map((rows, index) =>
    rows.slice(earlier[index]?.length),
  )

  const resumed = yield* reopen(filename, resume(filename))

  return {
    crashed,
    wal: wal.size,
    saved,
    after,
    sequences,
    receipts,
    resumed,
    events: savedEvents(filename),
  }
})

const journalSequences = (filename: string, after: number) => {
  using db = new Database(filename, { readonly: true })

  return db
    .query<{ sequence: number }, [number]>(
      'SELECT sequence FROM workspace_changes WHERE sequence > ? ORDER BY sequence',
    )
    .all(after)
    .map(({ sequence }) => sequence)
}

const saveTasks = `
  INSERT INTO thread_events (thread_id, sequence, payload, recorded_at) VALUES
    ('closed', 1, '{"_tag":"TaskAsked"}', 7),
    ('closed', 2, '{"_tag":"RunEnded","runId":"run"}', 8),
    ('open', 1, '{"_tag":"TaskAsked"}', 9);
`

const saveFirstRelease = (filename: string) => {
  using db = new Database(filename)

  db.exec(`
    CREATE TABLE thread_events (thread_id TEXT, sequence INTEGER, payload TEXT, recorded_at INTEGER,
      PRIMARY KEY (thread_id, sequence)) WITHOUT ROWID;
    ${saveTasks}
  `)
}

const saveDowngrade = (filename: string) => {
  using db = new Database(filename)

  for (const { name, sql } of replacedTaskTriggers[0] ?? []) {
    db.run(`DROP TRIGGER ${name}`)

    db.run(sql)
  }

  db.exec(`
    CREATE INDEX thread_events_delivery_settled ON thread_events (thread_id, sequence)
      WHERE CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag')
        IN ('InputWithdrawn', 'ThreadRequestClosed', 'ThreadNotificationSkipped') END;
    ${saveTasks}
  `)
}

const beforeUpgradeCommit = Effect.fnUntraced(function* (filename: string) {
  const earlier = inspect(filename)
  const crashed = yield* crash('BeforeUpgradeCommit', filename)
  const reopened = inspect(filename, true)

  const tasks = yield* reopen(
    filename,
    Effect.gen(function* () {
      const store = yield* ThreadStore
      const before = yield* readOpenTaskRuns(filename)

      yield* store.append(ThreadId.make('open'), { _tag: 'RunCancelled', runId: RunId.make('run') })

      return { before, after: yield* readOpenTaskRuns(filename) }
    }),
  )

  const settled = inspect(filename)
    .schema.map(([name]) => String(name))
    .filter((name) => name.startsWith('thread_events_delivery_settled'))

  const events = savedEvents(filename).filter(
    ([thread]) => thread === 'closed' || thread === 'open',
  )

  return { earlier, crashed, reopened, tasks, settled, events }
})

const scenario = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.realPath(yield* fs.makeTempDirectoryScoped())

  const saved = join(directory, 'saved.sqlite')
  const commit = join(directory, 'commit.sqlite')
  const reply = join(directory, 'reply.sqlite')
  const upgrade = join(directory, 'upgrade.sqlite')
  const downgrade = join(directory, 'downgrade.sqlite')

  yield* reopen(saved, saveEarlierEvents)

  for (const filename of [commit, reply, downgrade]) {
    using db = new Database(saved)

    yield* fs.writeFile(filename, db.serialize())
  }

  saveFirstRelease(upgrade)

  saveDowngrade(downgrade)

  return yield* Effect.all(
    {
      beforeCommit: beforeCommit(commit),
      beforeReply: beforeReply(reply),
      firstRelease: beforeUpgradeCommit(upgrade),
      downgrade: beforeUpgradeCommit(downgrade),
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

const events = [
  ['answer', 1, 'QuestionAsked'],
  ['cell', 1, 'CellStarted'],
  ['cell', 2, 'CellEnded'],
  ['coordinator', 1, 'TaskDelegated'],
  ['guarded', 1, 'RunCancelled'],
  ['input', 1, 'InputQueued'],
  ['opening', 1, 'InputAccepted'],
  ['opening', 2, 'ItemCompleted'],
  ['opening', 3, 'ToolCallStarted'],
  ['output', 1, 'ItemCompleted'],
  ['output', 2, 'ToolCallStarted'],
  ['output', 3, 'ToolCallFinished'],
  ['waiting', 1, 'CommandSessionOpened'],
]

const projected = {
  integrity: [['ok']],
  tails: [
    ['answer', 1],
    ['cell', 2],
    ['coordinator', 1],
    ['guarded', 1],
    ['input', 1],
    ['opening', 2],
    ['output', 3],
    ['waiting', 1],
  ],
  changes: [['cell'], ['coordinator'], ['input'], ['opening'], ['output'], ['waiting']],
  outputs: [['output', 3]],
  cells: [['cell', '[["key","1"]]']],
  waits: [['waiting', 7, 'Build', 0]],
  tasks: [['coordinator']],
}

const resumed = {
  output: [{ _tag: 'Completed', content: 'complete output' }],
  completedAgain: 'append',
  submitted: 'input',
  conflict: 'InputIdConflict',
  input: ['InputQueued'],
  opening: ['InputAccepted', 'ItemCompleted', 'ToolCallStarted'],
}

test('a writer killed before a shared commit leaves only the earlier commits', () => {
  const { crashed, earlier, reopened } = observed.beforeCommit

  expect(crashed).toEqual({
    signal: 'SIGKILL',
    reports: [group, { after: 'LastInsert', journal: [{ journal_mode: 'wal' }] }],
  })

  expect(earlier.integrity).toEqual([['ok']])
  expect(reopened).toEqual(earlier)
})

test('the next process saves the lost batch once at the sequences it never used', () => {
  const { recovered, events: saved } = observed.beforeCommit

  expect<unknown>(recovered).toEqual({
    input: [],
    batch: [[3], [2], 'append', [], [1], [1], [1], [2]],
    projections: projected,
    resumed,
  })

  expect(saved).toEqual(events)
})

test('a writer killed after the commit but before its reply keeps every accepted member', () => {
  const { crashed, wal, saved, receipts } = observed.beforeReply

  expect(crashed).toEqual({
    signal: 'SIGKILL',
    reports: [group, [...receipts.slice(0, 2), 'Rejected', 'Superseded', ...receipts.slice(4)]],
  })

  expect(wal).toBeGreaterThan(0)
  expect(saved).toEqual(projected)
})

test('the committed batch has no gaps after the pre-crash workspace cursor', () => {
  const { after, sequences } = observed.beforeReply

  expect(sequences.length).toBeGreaterThan(0)
  expect(sequences).toEqual(sequences.map((_, index) => after + index + 1))
})

test('the next process continues after a lost reply without repeating the input or the cell', () => {
  expect<unknown>(observed.beforeReply.resumed).toEqual(resumed)
  expect(observed.beforeReply.events).toEqual(events)
})

test.each([
  { saved: 'the first release', upgrade: 'firstRelease' },
  { saved: 'an earlier release after a downgrade', upgrade: 'downgrade' },
] as const)(
  'a writer killed before an upgrade commits leaves the schema of $saved for the next upgrade',
  ({ upgrade }) => {
    const { crashed, earlier, reopened, tasks, settled, events: saved } = observed[upgrade]

    expect(crashed).toEqual({ signal: 'SIGKILL', reports: ['BeforeUpgradeCommit'] })
    expect(reopened).toEqual(earlier)
    expect(tasks).toEqual({ before: [{ threadId: ThreadId.make('open'), sequence: 1 }], after: [] })
    expect(settled).toEqual(['thread_events_delivery_settled_case'])

    expect(saved).toEqual([
      ['closed', 1, 'TaskAsked'],
      ['closed', 2, 'RunEnded'],
      ['open', 1, 'TaskAsked'],
      ['open', 2, 'RunCancelled'],
    ])
  },
)
