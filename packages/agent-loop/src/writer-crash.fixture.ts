import { dirname } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { CellId, InputId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { legacyQuestion } from '@harness/contracts/question'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Deferred, Effect, Fiber, FileSystem, Schema, Stream } from 'effect'

import type { WorkerInbound, WorkerResponse } from './database-protocol.ts'
import { openEventDatabase } from './event-schema.ts'
import { crashDatabase, reportCrash } from './process-crash.test-utils.ts'
import { residentDatabaseWorkers, serverDatabase } from './thread-database.ts'
import { ThreadStore } from './thread-store.ts'

const runId = RunId.make('run')
const toolCallId = ToolCallId.make('call')
const cellId = CellId.make('cell')

const output = ThreadId.make('output')
const cell = ThreadId.make('cell')
const answer = ThreadId.make('answer')
const guarded = ThreadId.make('guarded')

export const input = ThreadId.make('input')
export const inputId = InputId.make('input')
export const opening = ThreadId.make('opening')

const call: ThreadEventData = {
  _tag: 'ItemCompleted',
  runId,
  responseId: ResponseId.make('response'),
  item: { _tag: 'ToolCall', toolCallId, name: 'work', arguments: {} },
}

export const started: ThreadEventData = { _tag: 'ToolCallStarted', runId, toolCallId }

const finished = (content: string): ThreadEventData => ({
  _tag: 'ToolCallFinished',
  runId,
  toolCallId,
  outcome: { _tag: 'Completed', content },
})

const writerDatabase = (filename: string) =>
  Effect.flatMap(serverDatabase(filename), (server) =>
    server ? Effect.succeed(server.writer) : Effect.die('Missing server database'),
  )

export const saveEarlierEvents = Effect.gen(function* () {
  const store = yield* ThreadStore

  yield* store.append(output, call)

  yield* store.append(output, started)

  yield* store.startCell(cell, { _tag: 'CellStarted', runId, cellId, toolCallId })

  yield* store.append(answer, {
    _tag: 'QuestionAsked',
    runId,
    toolCallId,
    questions: [legacyQuestion('Continue?', ['Yes'])],
  })

  yield* store.append(guarded, { _tag: 'RunCancelled', runId })

  yield* store.append(opening, { _tag: 'InputAccepted', inputId, runId })
})

export const completeCell = (store: ThreadStore['Service']) =>
  store.commitCell(
    cell,
    { _tag: 'CellEnded', runId, cellId, status: 'Completed' },
    [['key', '1']],
    new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT),
  )

const appends = (store: ThreadStore['Service']) => [
  store.appendBatch(output, [finished('[Output truncated.]')], {
    bytes: new TextEncoder().encode('complete output'),
    partial: false,
  }),
  Effect.map(completeCell(store), (event) => [event]),
  store.appendBatch(answer, [
    {
      _tag: 'QuestionAnswered',
      runId,
      toolCallId,
      inputId: InputId.make('answer'),
      text: 'Yes',
    },
    finished('Yes'),
  ]),
  store.appendBatch(guarded, [{ _tag: 'RunEnded', runId }], undefined, {
    threadId: guarded,
    after: 0,
    tags: ['RunCancelled'],
  }),
  store.appendBatch(ThreadId.make('waiting'), [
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
  ]),
  store.appendBatch(ThreadId.make('coordinator'), [
    {
      _tag: 'TaskDelegated',
      runId,
      toolCallId,
      worker: ThreadId.make('worker'),
      task: 'Check the result',
    },
  ]),
  store.appendBatch(input, [
    {
      _tag: 'InputQueued',
      inputId,
      text: 'Continue',
      delivery: 'Interrupt',
      attachments: [],
      mentions: [],
    },
  ]),
  store.appendBatch(opening, [call]),
]

export const saveSharedBatch = Effect.fnUntraced(function* (filename: string) {
  const store = yield* ThreadStore
  const { sql } = yield* writerDatabase(filename)

  yield* sql.unsafe(`
    CREATE TEMP TRIGGER reject_answer BEFORE INSERT ON main.thread_events
    WHEN NEW.thread_id = 'answer' AND NEW.sequence = 3
    BEGIN SELECT RAISE(ABORT, 'rejected'); END
  `)

  const pending = yield* Effect.scoped(
    Effect.andThen(
      sql.reserve,
      Effect.forEach(appends(store), (append) =>
        append.pipe(
          Effect.match({
            onSuccess: (saved) => saved.map(({ sequence }) => sequence),
            onFailure: ({ operation }) => operation,
          }),
          Effect.forkChild({ startImmediately: true }),
        ),
      ),
    ),
  )

  return yield* Fiber.joinAll(pending)
})

const die = () => process.kill(process.pid, 'SIGKILL')

const receipts = (response: WorkerResponse) =>
  response._tag === 'Append'
    ? response.value.map((result) =>
        result._tag === 'Committed'
          ? result.receipts.map(({ sequence, recordedAt }) => [sequence, recordedAt])
          : result._tag,
      )
    : undefined

class CrashingWriter extends Worker {
  #upgrading = false
  readonly #database: string

  constructor(url: URL, database: string) {
    super(url)

    this.#database = database

    this.addEventListener('message', (event: MessageEvent<WorkerResponse>) => {
      const saved = receipts(event.data)

      if (saved) {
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

    if (message._tag === 'Query' && message.text.includes('EXISTS thread_events_account_binding')) {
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

const savedTails =
  '{"answer":1,"cell":2,"coordinator":1,"guarded":1,"input":1,"opening":2,"output":3,"waiting":1}'

const holdLastInsert = Effect.fnUntraced(function* (filename: string, mark: string) {
  const { sql } = yield* writerDatabase(filename)

  yield* sql`ATTACH DATABASE ${mark} AS mark`

  yield* sql`PRAGMA mark.journal_mode = MEMORY`

  yield* sql`CREATE TABLE mark.reached (sequence INTEGER)`

  yield* sql`PRAGMA mark.journal_mode = DELETE`

  yield* sql.unsafe(`
    CREATE TEMP TRIGGER hold_last_insert AFTER INSERT ON main.thread_events
    WHEN NEW.thread_id = 'opening' AND '${savedTails}' = (
      SELECT json_group_object(thread_id, tail) FROM (
        SELECT thread_id, MAX(sequence) AS tail FROM main.thread_events
        GROUP BY thread_id ORDER BY thread_id
      )
    )
    BEGIN
      INSERT INTO reached VALUES (NEW.sequence);
      SELECT (
        WITH RECURSIVE endless(n) AS (SELECT 1 UNION ALL SELECT n FROM endless)
        SELECT COUNT(*) FROM endless
      );
    END
  `)

  return yield* sql<{ readonly journal_mode: string }>`PRAGMA main.journal_mode`
})

const dieBeforeCommit = Effect.fnUntraced(function* (filename: string) {
  const fs = yield* FileSystem.FileSystem
  const mark = filename + '.mark'
  const journal = yield* holdLastInsert(filename, mark)
  const ready = yield* Deferred.make<void>()

  const writing = yield* Deferred.await(ready).pipe(
    Effect.andThen(saveSharedBatch(filename)),
    Effect.forkChild({ startImmediately: true }),
  )

  const reached = fs
    .watch(dirname(filename), { onReady: () => Deferred.doneUnsafe(ready, Effect.void) })
    .pipe(
      Stream.filterEffect(() => fs.exists(mark + '-journal')),
      Stream.runHead,
      Effect.flatMap((signal) => Effect.fromOption(signal)),
    )

  yield* Effect.raceFirst(
    reached,
    Fiber.join(writing).pipe(Effect.andThen(Effect.die('Append ended before the last insert.'))),
  )

  reportCrash(filename, { after: 'LastInsert', journal })

  die()
})

const writes = {
  BeforeCommit: (filename: string) =>
    dieBeforeCommit(filename).pipe(
      Effect.provide([ThreadStore.sqlite(filename), BunFileSystem.layer]),
    ),
  BeforeReply: (filename: string) =>
    Effect.asVoid(saveSharedBatch(filename)).pipe(Effect.provide(ThreadStore.sqlite(filename))),
  BeforeUpgradeCommit: (filename: string) => Effect.asVoid(openEventDatabase(filename)),
}

if (import.meta.main) {
  const [boundary] = Schema.decodeUnknownSync(
    Schema.Tuple([Schema.Literals(['BeforeCommit', 'BeforeReply', 'BeforeUpgradeCommit'])]),
  )(Bun.argv.slice(3))

  const filename = crashDatabase()

  await writes[boundary](filename).pipe(
    Effect.provide(
      residentDatabaseWorkers(filename, (url, readonly) =>
        readonly ? new Worker(url) : new CrashingWriter(url, filename),
      ),
    ),
    Effect.scoped,
    Effect.runPromise,
  )
}
