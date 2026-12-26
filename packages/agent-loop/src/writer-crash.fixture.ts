import { Database } from 'bun:sqlite'

import { CellId, InputId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Effect, Fiber, Schema } from 'effect'

import type { AppendInput, WorkerInbound, WorkerResponse } from './database-protocol.ts'
import { appendEvents } from './database-worker-append.ts'
import { openEventDatabase } from './event-schema.ts'
import { crashDatabase, reportCrash } from './process-crash.test-utils.ts'
import { serverDatabase, threadDatabaseWorkers } from './thread-database.ts'
import { ThreadStore } from './thread-store.ts'

const runId = RunId.make('run')
const toolCallId = ToolCallId.make('call')
const cellId = CellId.make('cell')
const inputId = InputId.make('input')

const output = ThreadId.make('output')
const cell = ThreadId.make('cell')
const opening = ThreadId.make('opening')

const call = (path: string): ThreadEventData => ({
  _tag: 'ItemCompleted',
  runId,
  responseId: ResponseId.make('response'),
  item: { _tag: 'ToolCall', toolCallId, name: 'work', arguments: { path } },
})

const started: ThreadEventData = { _tag: 'ToolCallStarted', runId, toolCallId }

const submitted: ReadonlyArray<ThreadEventData> = [
  {
    _tag: 'InputQueued',
    inputId,
    text: 'Continue',
    delivery: 'Interrupt',
    attachments: [],
    mentions: [],
  },
  {
    _tag: 'TaskDelegated',
    runId,
    toolCallId,
    worker: ThreadId.make('worker'),
    task: 'Check the result',
  },
  {
    _tag: 'CommandSessionOpened',
    runId,
    sessionId: 7,
    background: {
      id: 7,
      name: 'Build',
      completion: 'resume',
      status: 'running',
      startedAt: 1,
      command: 'make',
      lastLine: '',
    },
  },
]

const writerDatabase = (filename: string) =>
  Effect.flatMap(serverDatabase(filename), (server) =>
    server ? Effect.succeed(server.writer) : Effect.die('Missing server database'),
  )

export const saveEarlierEvents = Effect.gen(function* () {
  const store = yield* ThreadStore

  yield* store.appendBatch(output, [call('output'), started])

  yield* store.startCell(cell, { _tag: 'CellStarted', runId, cellId, toolCallId })

  yield* store.append(opening, { _tag: 'InputAccepted', inputId, runId })
})

const completion = { _tag: 'CellEnded', runId, cellId, status: 'Completed' } as const

const writes = [['key', '1']] as const
const stop = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)

export const completeCell = Effect.flatMap(ThreadStore, (store) =>
  store.commitCell(cell, completion, writes, stop),
)

const members: ReadonlyArray<AppendInput> = [
  {
    threadId: output,
    events: [
      {
        _tag: 'ToolCallFinished',
        runId,
        toolCallId,
        outcome: { _tag: 'Completed', content: '[Output truncated.]' },
      },
    ],
    lastOutput: { bytes: new TextEncoder().encode('complete output'), partial: false },
  },
  { threadId: cell, events: [completion], cell: { _tag: 'Commit', writes, stop } },
  { threadId: ThreadId.make('rejected'), events: [call('rejected'), started] },
  { threadId: ThreadId.make('input'), events: submitted },
  { threadId: opening, events: [call('opening'), started] },
]

const rejectStart = `
  CREATE TEMP TRIGGER reject_start BEFORE INSERT ON main.thread_events
  WHEN NEW.thread_id = 'rejected' AND NEW.sequence = 2
  BEGIN SELECT RAISE(ABORT, 'rejected'); END
`

export const saveSharedBatch = Effect.fnUntraced(function* (filename: string) {
  const { sql, append } = yield* writerDatabase(filename)

  yield* sql.unsafe(rejectStart)

  const pending = yield* Effect.scoped(
    Effect.andThen(
      sql.reserve,
      Effect.forEach(members, (member) =>
        Effect.forkChild(Effect.exit(append(member)), { startImmediately: true }),
      ),
    ),
  )

  const exits = yield* Fiber.joinAll(pending)

  return exits.map(({ _tag }) => _tag)
})

const die = () => process.kill(process.pid, 'SIGKILL')

const receipts = ({ data }: MessageEvent<WorkerResponse>) =>
  data._tag === 'Append'
    ? data.value.map((result) =>
        result._tag === 'Committed'
          ? result.receipts.map(({ sequence, recordedAt }) => [sequence, recordedAt])
          : result._tag,
      )
    : undefined

class CrashingWriter extends Worker {
  #upgrading = false
  readonly #database: string
  readonly #boundary: string

  constructor(url: URL, database: string, boundary: string) {
    super(url)

    this.#database = database
    this.#boundary = boundary

    this.addEventListener('message', (event: MessageEvent<WorkerResponse>) => {
      const saved = receipts(event)

      if (boundary === 'BeforeReply' && saved) {
        event.stopImmediatePropagation()

        reportCrash(database, saved)

        die()
      }
    })
  }

  override postMessage(message: WorkerInbound) {
    if (message._tag === 'Append') {
      reportCrash(
        this.#database,
        message.group.map(({ threadId }) => threadId),
      )
    }

    if (
      this.#boundary === 'BeforeUpgradeCommit' &&
      message._tag === 'Query' &&
      message.text.includes('ALTER TABLE thread_events')
    ) {
      this.#upgrading = true
    }

    if (this.#upgrading && message._tag === 'Query' && message.text === 'COMMIT') {
      reportCrash(this.#database, 'BeforeUpgradeCommit')

      die()
    } else {
      super.postMessage(message)
    }
  }
}

const dieBetweenEvents = async (filename: string) => {
  using db = new Database(filename, { readwrite: true })
  const journal = db.query<{ journal_mode: string }, []>('PRAGMA journal_mode').get()

  db.function('crash_writer', (previous: string, count: number) => {
    reportCrash(filename, [journal?.journal_mode ?? null, previous, count])

    die()

    Atomics.wait(new Int32Array(stop), 0, 0)
  })

  db.exec(rejectStart)

  db.exec(`
    CREATE TEMP TRIGGER crash_before_start BEFORE INSERT ON main.thread_events
    WHEN NEW.thread_id = 'opening' AND json_extract(NEW.payload, '$._tag') = 'ToolCallStarted'
    BEGIN
      SELECT crash_writer(
        (SELECT json_extract(payload, '$._tag') FROM thread_events
          WHERE thread_id = NEW.thread_id AND sequence = NEW.sequence - 1),
        (SELECT count(*) FROM thread_events)
      );
    END
  `)

  const group = members.map((member) => ({ ...member, recordedAt: 10 }))

  await appendEvents(db, group, async (connection) => {
    connection.run('BEGIN IMMEDIATE')
  })
}

if (import.meta.main) {
  const [boundary] = Schema.decodeUnknownSync(
    Schema.Tuple([Schema.Literals(['BetweenEvents', 'BeforeReply', 'BeforeUpgradeCommit'])]),
  )(Bun.argv.slice(3))

  const filename = crashDatabase()

  if (boundary === 'BetweenEvents') {
    await dieBetweenEvents(filename)
  } else {
    const write =
      boundary === 'BeforeUpgradeCommit'
        ? Effect.asVoid(openEventDatabase(filename))
        : saveSharedBatch(filename).pipe(
            Effect.provide(ThreadStore.sqlite(filename)),
            Effect.asVoid,
          )

    await write.pipe(
      Effect.provide(
        threadDatabaseWorkers(filename, (url, readonly) =>
          readonly ? new Worker(url) : new CrashingWriter(url, filename, boundary),
        ),
      ),
      Effect.scoped,
      Effect.runPromise,
    )
  }
}
