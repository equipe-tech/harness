import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { threadDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { ObjectiveId } from '@harness/contracts/board'
import { InputId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { legacyQuestion } from '@harness/contracts/question'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { makeThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Effect, FileSystem } from 'effect'

import { workspaceCatalogTables } from '../../../packages/agent-loop/src/workspace-catalog.fixture.ts'
import { localWorkspace, WorkspaceReader } from './workspace.ts'

const runId = RunId.make('run')
const inputId = InputId.make('input')
const toolCallId = ToolCallId.make('ask')
const progress = ResponseId.make('progress')
const final = ResponseId.make('final')
const accepted = { _tag: 'InputAccepted', runId, inputId } as const
const ended = { _tag: 'RunEnded', runId } as const

const text = (responseId: ResponseId, value: string) =>
  ({
    _tag: 'ItemCompleted',
    runId,
    responseId,
    item: { _tag: 'AssistantText', text: value },
  }) as const satisfies ThreadEventData

const response = (responseId: ResponseId, decision?: 'Continue' | 'End') =>
  ({
    _tag: 'ResponseEnded',
    responseId,
    runId,
    ...(decision && { decision }),
    model: 'stub',
    promptCharacters: 1,
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cacheWriteOneHour: 0 },
  }) as const satisfies ThreadEventData

const answered = { _tag: 'QuestionAnswered', runId, toolCallId, inputId, text: 'private' } as const

const asked = {
  _tag: 'QuestionAsked',
  runId,
  toolCallId,
  questions: [legacyQuestion('Which [account](private)?', []), legacyQuestion('Second?', [])],
} as const

const done = { id: ThreadId.make('done'), kind: 'Done', sequence: 7 } as const
const empty = { id: ThreadId.make('empty'), kind: 'Done', sequence: 6 } as const
const waiting = { id: ThreadId.make('waiting'), kind: 'Waiting', sequence: 4 } as const

test('previews only the current form or committed final answer of a listed coordinator', async () => {
  await Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped()
    const filename = join(directory, 'threads.sqlite')
    using db = new Database(filename)

    db.exec(`
      PRAGMA journal_mode = WAL;
      ${workspaceCatalogTables}
      INSERT INTO threads (id, cwd, model, thinking) VALUES
        ('done', '/a', 'stub', 'low'), ('empty', '/b', 'stub', 'low'), ('waiting', '/c', 'stub', 'low');
    `)

    yield* Effect.gen(function* () {
      const store = yield* ThreadStore
      const reader = yield* WorkspaceReader
      const earlier = [accepted, text(progress, 'Progress'), response(progress, 'Continue')]

      yield* store.appendBatch(done.id, [
        ...earlier,
        text(final, '~~~js\nprivate\n~~~'),
        text(final, '**Fixed** [login](https://private.test)\nSecond line'),
        response(final, 'End'),
        ended,
      ])

      yield* store.appendBatch(empty.id, [
        ...earlier,
        {
          _tag: 'ItemCompleted',
          responseId: final,
          runId,
          item: { _tag: 'Reasoning', text: 'private' },
        },
        response(final, 'End'),
        ended,
      ])

      yield* store.appendBatch(waiting.id, [accepted, asked, answered, asked])

      const before = yield* reader.readWorkspace()

      expect(before.threads[0]).toMatchObject({
        status: 'Done',
        alert: { kind: 'Done', sequence: 7 },
      })

      expect(before.threads[2]?.alert).toEqual({ kind: 'Waiting', count: 2, sequence: 4 })

      db.run("UPDATE threads SET read_sequence = 7 WHERE id = 'done'")

      expect((yield* reader.readWorkspace()).threads[0]).toMatchObject({
        status: 'Idle',
        alert: { kind: 'Done', sequence: 7 },
      })

      const previews = reader.GetThreadAlertPreviews({
        keys: [done, empty, waiting, { ...waiting, sequence: 2 }, { ...done, kind: 'Waiting' }],
      })

      expect(yield* previews).toEqual([
        { ...done, text: 'Fixed login' },
        { ...empty, text: null },
        { ...waiting, text: 'Which account?' },
      ])

      db.exec(`
        UPDATE threads SET coordinator = 'done' WHERE id = 'waiting';
        UPDATE threads SET archived_at = 1 WHERE id = 'empty';
        INSERT INTO projects (path, removed_at) VALUES ('/a', 1);
      `)

      expect(yield* previews).toEqual([])

      db.exec('UPDATE threads SET coordinator = NULL, archived_at = NULL; DELETE FROM projects;')

      yield* store.append(done.id, { ...accepted, runId: RunId.make('next') })

      yield* store.append(waiting.id, answered)

      expect(yield* previews).toEqual([{ ...empty, text: null }])

      const savedRun = RunId.make('legacy')
      const legacy = { ...empty, sequence: 10 }

      yield* store.appendBatch(empty.id, [
        { ...accepted, runId: savedRun, inputId: InputId.make('legacy') },
        { ...text(final, 'Previously saved answer'), runId: savedRun },
        { ...response(final), runId: savedRun },
        { ...ended, runId: savedRun },
      ])

      expect(yield* reader.GetThreadAlertPreviews({ keys: [legacy] })).toEqual([
        { ...legacy, text: 'Previously saved answer' },
      ])
    }).pipe(
      Effect.provide(ThreadStore.sqlite(filename)),
      Effect.provide(localWorkspace(filename, yield* makeThreadAuthority)),
      Effect.provide(threadDatabaseWorkers(filename)),
    )
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise)
})

test('previews a report as the result of the run that submitted it and never of another run', async () => {
  await Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped()
    const filename = join(directory, 'threads.sqlite')
    using db = new Database(filename)

    db.exec(`
      PRAGMA journal_mode = WAL;
      ${workspaceCatalogTables}
      INSERT INTO threads (id, cwd, model, thinking) VALUES
        ('silent', '/a', 'stub', 'low'), ('spoken', '/b', 'stub', 'low'),
        ('during', '/c', 'stub', 'low'), ('after', '/d', 'stub', 'low'),
        ('recovered', '/e', 'stub', 'low'), ('read', '/f', 'stub', 'low'),
        ('reopened', '/g', 'stub', 'low'), ('held', '/h', 'stub', 'low');
    `)

    yield* Effect.gen(function* () {
      const store = yield* ThreadStore
      const reader = yield* WorkspaceReader
      const other = { runId: RunId.make('other'), inputId: InputId.make('other') }
      const receipt = { objective: ObjectiveId.make('import'), revision: 8 }

      const called = (name: string) =>
        [
          {
            _tag: 'ItemCompleted',
            responseId: final,
            runId,
            item: { _tag: 'ToolCall', toolCallId: ToolCallId.make(name), name, arguments: {} },
          },
          { _tag: 'ToolCallStarted', runId, toolCallId: ToolCallId.make(name) },
          {
            _tag: 'ToolCallFinished',
            runId,
            toolCallId: ToolCallId.make(name),
            outcome: { _tag: 'Completed', content: JSON.stringify(receipt) },
          },
        ] as const satisfies ReadonlyArray<ThreadEventData>

      const sealed = [...called('review_board'), response(final, 'End')]
      const boardRead = called('board').map((event) => ({ ...event, runId: other.runId }))

      const submitted = [...sealed, ended]

      const report = {
        _tag: 'BoardReportDelivered',
        ...receipt,
        deliveryId: 'delivery',
        text: 'The import **works**.\n\n- Build passes.',
      } as const satisfies ThreadEventData

      const silent = { id: ThreadId.make('silent'), kind: 'Done', sequence: 6 } as const
      const spoken = { id: ThreadId.make('spoken'), kind: 'Done', sequence: 7 } as const
      const recovered = { id: ThreadId.make('recovered'), kind: 'Done', sequence: 7 } as const
      const during = { id: ThreadId.make('during'), kind: 'Done', sequence: 11 } as const
      const after = { id: ThreadId.make('after'), kind: 'Done', sequence: 9 } as const
      const read = { id: ThreadId.make('read'), kind: 'Done', sequence: 12 } as const
      const reopened = { id: ThreadId.make('reopened'), kind: 'Done', sequence: 10 } as const
      const held = { id: ThreadId.make('held'), kind: 'Done', sequence: 9 } as const
      const keys = [silent, spoken, during, after, recovered, read, reopened, held]

      const newer = [
        { ...accepted, inputId: other.inputId },
        text(progress, 'Newer answer.'),
        response(progress, 'End'),
        ended,
      ]

      yield* store.appendBatch(silent.id, [accepted, ...submitted])

      yield* store.appendBatch(spoken.id, [
        accepted,
        text(final, 'Submitting the report.'),
        ...submitted,
      ])

      yield* store.appendBatch(during.id, [
        accepted,
        ...submitted,
        { ...accepted, ...other },
        report,
        { ...text(final, 'Other answer.'), runId: other.runId },
        { ...response(final, 'End'), runId: other.runId },
        { ...ended, runId: other.runId },
      ])

      yield* store.appendBatch(after.id, [
        accepted,
        ...submitted,
        { ...accepted, ...other },
        { ...response(final, 'End'), runId: other.runId },
        { ...ended, runId: other.runId },
      ])

      yield* store.appendBatch(recovered.id, [accepted, ...sealed, report, ended])

      yield* store.appendBatch(reopened.id, [accepted, ...sealed, report, ...newer])

      yield* store.appendBatch(held.id, [accepted, ...sealed, ...newer])

      yield* store.appendBatch(read.id, [
        accepted,
        ...submitted,
        { ...accepted, ...other },
        ...boardRead,
        { ...response(final, 'End'), runId: other.runId },
        { ...ended, runId: other.runId },
      ])

      const rows = Effect.map(reader.readWorkspace(), ({ threads }) =>
        threads.map(({ id, status, alert }) => ({ id, status, alert })),
      )

      const before = yield* rows

      expect(before).toMatchObject(
        keys.map(({ id, sequence }) => ({ id, status: 'Done', alert: { kind: 'Done', sequence } })),
      )

      const previews = Effect.map(reader.GetThreadAlertPreviews({ keys }), (found) =>
        found.map(({ id, text: preview }) => [id, preview]),
      )

      expect(yield* previews).toEqual([
        ['silent', null],
        ['spoken', 'Submitting the report.'],
        ['during', 'Other answer.'],
        ['after', null],
        ['recovered', 'The import works.'],
        ['read', null],
        ['reopened', 'Newer answer.'],
        ['held', 'Newer answer.'],
      ])

      for (const { id } of [silent, spoken, after, read, held]) {
        yield* store.append(id, report)
      }

      expect(yield* rows).toEqual(before)

      expect(yield* previews).toEqual([
        ['silent', 'The import works.'],
        ['spoken', 'The import works.'],
        ['during', 'Other answer.'],
        ['after', null],
        ['recovered', 'The import works.'],
        ['read', null],
        ['reopened', 'Newer answer.'],
        ['held', 'Newer answer.'],
      ])
    }).pipe(
      Effect.provide(ThreadStore.sqlite(filename)),
      Effect.provide(localWorkspace(filename, yield* makeThreadAuthority)),
      Effect.provide(threadDatabaseWorkers(filename)),
    )
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise)
})
