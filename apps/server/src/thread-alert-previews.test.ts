import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { threadDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { legacyQuestion } from '@harness/contracts/question'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Effect, FileSystem } from 'effect'
import type { Schema } from 'effect'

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
      CREATE TABLE projects (path TEXT PRIMARY KEY, removed_at INTEGER);
      CREATE TABLE threads (
        id TEXT PRIMARY KEY, cwd TEXT, model TEXT, thinking TEXT, read_sequence INTEGER DEFAULT 0,
        coordinator TEXT, archived_at INTEGER
      ) WITHOUT ROWID;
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
        INSERT INTO projects VALUES ('/a', 1);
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

      const phased = (value: string, phase: 'Commentary' | 'PartialAnswer' | 'FinalAnswer') => ({
        ...text(final, value),
        item: { _tag: 'AssistantText', text: value, phase },
      })

      const seed = (name: string, events: ReadonlyArray<Schema.Json>) => {
        const id = ThreadId.make(name)

        db.run("INSERT INTO threads (id, cwd, model, thinking) VALUES (?, '/d', 'stub', 'low')", [
          id,
        ])

        for (const [index, event] of [accepted, ...events, ended].entries()) {
          db.run('INSERT INTO thread_events (thread_id, sequence, payload) VALUES (?, ?, ?)', [
            id,
            index + 1,
            JSON.stringify(event),
          ])
        }

        return { id, sequence: events.length + 2, kind: 'Done' } as const
      }

      const explicit = seed('explicit', [
        phased('Older attempt', 'FinalAnswer'),
        { _tag: 'ResponseStarted', runId, responseId: final },
        text(final, 'Unphased'),
        phased('Checking', 'Commentary'),
        phased('Draft', 'PartialAnswer'),
        phased('~~~js\nprivate\n~~~', 'FinalAnswer'),
        phased('Published', 'FinalAnswer'),
        { ...response(final, 'End'), outcome: { _tag: 'Completed' } },
      ])

      const draft = seed('draft', [
        phased('Checking', 'Commentary'),
        phased('Draft', 'PartialAnswer'),
        response(final, 'End'),
      ])

      const interrupted = seed('interrupted', [
        text(final, 'Previous'),
        response(final, 'End'),
        { _tag: 'ResponseInterrupted', runId, responseId: progress },
      ])

      const failed = seed('failed', [
        text(final, 'Previous'),
        response(final, 'End'),
        { _tag: 'ResponseFailed', runId, responseId: progress },
      ])

      const limited = seed('limited', [
        text(final, 'Cut short'),
        { ...response(final), outcome: { _tag: 'OutputLimit' } },
      ])

      const tool = seed('tool', [
        text(final, 'Before tool'),
        { ...text(final, ''), item: { _tag: 'ToolCall', toolCallId, name: 'read', arguments: {} } },
        response(final),
      ])

      const recovered = seed('recovered', [
        text(final, 'Saved answer'),
        { ...response(final, 'End'), outcome: { _tag: 'Completed' } },
        {
          _tag: 'RunPaused',
          runId,
          reason: 'ThreadStoreFailed',
          message: 'The agent loop could not read or write the thread history.',
        },
      ])

      expect(
        yield* reader.GetThreadAlertPreviews({
          keys: [explicit, draft, interrupted, failed, limited, tool, recovered],
        }),
      ).toEqual([
        { ...explicit, text: 'Published' },
        { ...draft, text: null },
        { ...interrupted, text: null },
        { ...failed, text: null },
        { ...limited, text: null },
        { ...tool, text: null },
        { ...recovered, text: 'Saved answer' },
      ])
    }).pipe(
      Effect.provide(ThreadStore.sqlite(filename)),
      Effect.provide(localWorkspace(filename)),
      Effect.provide(threadDatabaseWorkers(filename)),
    )
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise)
})
