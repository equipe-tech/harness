import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { CellId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Effect, FileSystem, Layer, Stream } from 'effect'

import {
  exec,
  loopLayer,
  responseEnded,
  scriptedProvider,
  stop,
  thread,
} from './agent-loop.fixture.ts'
import { AgentLoop } from './agent-loop.ts'
import { appendEvents } from './database-worker-append.ts'
import { threadDatabaseWorkers } from './thread-database.ts'
import { ThreadStore } from './thread-store.ts'
import { ToolOutputSpill } from './tool-output.ts'

const command = 'text("a".repeat(40000) + " Qu" + "artz " + "b".repeat(40000))'

const run = (filename: string, code = command) => {
  const provider = scriptedProvider([
    () => Stream.make(exec('first', code), exec('second', code), responseEnded('ToolUse')),
    stop,
  ])

  return Effect.gen(function* () {
    const loop = yield* AgentLoop

    yield* loop.submit(thread, 'Inspect the output', 'Interrupt')

    yield* loop.run(thread)
  }).pipe(
    Effect.scoped,
    Effect.provide(
      loopLayer(
        provider.layer,
        [],
        filename,
        undefined,
        ToolOutputSpill.forDatabase(filename).pipe(Layer.provide(BunFileSystem.layer), Layer.orDie),
      ),
    ),
    Effect.provide(threadDatabaseWorkers(filename)),
  )
}

test('a restart preserves the middle of both results without the files or a second stored copy', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = join(yield* fs.makeTempDirectoryScoped(), 'results.sqlite')

    yield* fs.writeFile(path, new Uint8Array())

    yield* run(path)

    yield* ToolOutputSpill.pipe(
      Effect.flatMap((spill) => spill.purge(thread)),
      Effect.provide(ToolOutputSpill.forDatabase(path)),
    )

    const context = yield* Layer.build(ThreadStore.sqlite(path))
    const store = yield* ThreadStore.pipe(Effect.provide(context))
    const history = yield* store.readForRun(thread)
    const previews = history.filter((event) => event._tag === 'ToolCallFinished')

    expect(previews).toHaveLength(2)
    expect(JSON.stringify(previews)).not.toContain('Quartz')

    const restored = yield* store.evidence(thread, history)

    expect(
      restored.filter((event) => event._tag === 'ToolCallFinished').map((event) => event.outcome),
    ).toEqual(
      Array.from({ length: 2 }, () => ({
        _tag: 'Completed',
        content: 'Script completed.\n' + 'a'.repeat(40_000) + ' Quartz ' + 'b'.repeat(40_000),
      })),
    )

    const lookup = store.searchLog(thread, { search: 'Quartz', source: 'tool' }, () => [])
    const found = yield* lookup

    expect(found.events).toHaveLength(2)

    using db = new Database(path)

    const count = () => db.query('SELECT count(*) AS copies FROM thread_tool_outputs').get()

    expect(count()).toEqual({ copies: 1 })

    db.run("UPDATE thread_tool_outputs SET body = X'01'")

    expect(yield* store.evidence(thread, previews)).toEqual(previews)

    expect((yield* lookup).events).toEqual([])

    db.run(
      'DELETE FROM thread_events WHERE sequence = (SELECT min(sequence) FROM thread_output_refs)',
    )

    expect(count()).toEqual({ copies: 1 })

    db.run('DELETE FROM thread_events')

    expect(count()).toEqual({ copies: 0 })
    expect(db.query('SELECT count(*) AS refs FROM thread_output_refs').get()).toEqual({ refs: 0 })
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise))

test('a failed link rolls back the event and the blob, and clipped failures stay marked', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = join(yield* fs.makeTempDirectoryScoped(), 'failure.sqlite')
    const context = yield* Layer.build(ThreadStore.sqlite(path))
    const store = yield* ThreadStore.pipe(Effect.provide(context))

    const failed = {
      _tag: 'ToolCallFinished',
      runId: RunId.make('run'),
      toolCallId: ToolCallId.make('call'),
      outcome: {
        _tag: 'Failed',
        message: '[Output truncated. Could not save the retained output.]',
      },
    } as const

    const output = { bytes: Buffer.from('A partial failure'), partial: true }

    using db = new Database(path)

    db.run(
      "CREATE TRIGGER refuse BEFORE INSERT ON thread_output_refs BEGIN SELECT RAISE(ABORT, 'refused'); END",
    )

    expect((yield* Effect.flip(store.append(thread, failed, output))).operation).toBe('append')
    expect(yield* store.read(thread)).toEqual([])

    expect(db.query('SELECT count(*) AS copies FROM thread_tool_outputs').get()).toEqual({
      copies: 0,
    })

    db.run('DROP TRIGGER refuse')

    const saved = yield* store.append(thread, failed, output)

    expect(yield* store.evidence(thread, [saved])).toMatchObject([
      {
        sequence: 1,
        outcome: {
          _tag: 'Failed',
          message: 'A partial failure\n[Output clipped before retention.]',
        },
      },
    ])
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise))

const preview = '[Output truncated. Could not save the full output.]'

const storage = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = join(yield* fs.makeTempDirectoryScoped(), 'retained.sqlite')
  const context = yield* Layer.build(ThreadStore.sqlite(path))
  const store = yield* ThreadStore.pipe(Effect.provide(context))

  const save = (call: string, bytes: Uint8Array) =>
    store.append(
      thread,
      {
        _tag: 'ToolCallFinished',
        runId: RunId.make('run'),
        toolCallId: ToolCallId.make(call),
        outcome: { _tag: 'Completed', content: preview },
      },
      { bytes, partial: false },
    )

  return { path, store, save }
})

const contents = (events: ReadonlyArray<ThreadEvent>) =>
  events.flatMap((event) =>
    event._tag === 'ToolCallFinished' && event.outcome._tag === 'Completed'
      ? [event.outcome.content]
      : [],
  )

test('evidence keeps an older preview over the read budget and expands it when read alone', () =>
  Effect.gen(function* () {
    const { store, save } = yield* storage
    const older = yield* save('first', Buffer.alloc(33_554_432, 'a'))
    const newer = yield* save('second', Buffer.from('Newer observation'))

    expect(contents(yield* store.evidence(thread, [older, newer]))).toEqual([
      preview,
      'Newer observation',
    ])

    const [alone, unread] = contents(yield* store.evidence(thread, [older, newer], 1, 1))

    expect(alone).toHaveLength(33_554_432)
    expect(unread).toBe(preview)
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise))

test('a retained body with the wrong storage type leaves the other results readable', () =>
  Effect.gen(function* () {
    const { path, store, save } = yield* storage
    const damaged = yield* save('first', Buffer.from('Damaged observation'))
    const intact = yield* save('second', Buffer.from('Intact observation'))

    using db = new Database(path)

    db.run(`UPDATE thread_tool_outputs SET body = 'text'
      WHERE digest = (SELECT digest FROM thread_output_refs WHERE sequence = 1)`)

    expect(contents(yield* store.evidence(thread, [damaged, intact]))).toEqual([
      preview,
      'Intact observation',
    ])
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise))

test('the output of a cell that called recall does not use the read budget', () =>
  Effect.gen(function* () {
    const { store, save } = yield* storage
    const runId = RunId.make('run')
    const cellId = CellId.make('1')
    const cell = ToolCallId.make('cell')
    const observation = yield* save('first', Buffer.from('Gate A6'))

    const recalled = yield* store.appendBatch(thread, [
      { _tag: 'CellStarted', runId, cellId, toolCallId: cell },
      {
        _tag: 'ToolCallStarted',
        runId,
        toolCallId: ToolCallId.make('nested'),
        nested: { cellId, name: 'recall', arguments: {}, line: 1 },
      },
    ])

    const hidden = yield* save('cell', Buffer.alloc(33_554_432, 'a'))

    expect(contents(yield* store.evidence(thread, [observation, ...recalled, hidden]))).toEqual([
      'Gate A6',
      preview,
    ])
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise))

test('recovers a result saved before retention from its file when the preview has an ellipsis', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = join(yield* fs.makeTempDirectoryScoped(), 'legacy.sqlite')

    yield* fs.writeFile(path, new Uint8Array())

    yield* run(path, 'text("Wait… " + "a".repeat(40000) + " Quartz " + "b".repeat(40000))')

    using db = new Database(path)

    db.run('DELETE FROM thread_output_refs')

    const context = yield* Layer.build(ThreadStore.sqlite(path))
    const store = yield* ThreadStore.pipe(Effect.provide(context))
    const restored = yield* store.evidence(thread, yield* store.read(thread))
    const full = `Script completed.\nWait… ${'a'.repeat(40_000)} Quartz ${'b'.repeat(40_000)}`

    expect(contents(restored)).toEqual([full, full])
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise))

test('a damaged retained body keeps its preview instead of reading the file beside it', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = join(yield* fs.makeTempDirectoryScoped(), 'damaged.sqlite')

    yield* fs.writeFile(path, new Uint8Array())

    yield* run(path)

    using db = new Database(path)

    db.run("UPDATE thread_tool_outputs SET body = 'text'")

    const context = yield* Layer.build(ThreadStore.sqlite(path))
    const store = yield* ThreadStore.pipe(Effect.provide(context))
    const saved = yield* store.read(thread)

    expect(contents(yield* store.evidence(thread, saved))).toEqual(contents(saved))
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise))

const write = (id: string) => ({
  threadId: ThreadId.make(id),
  recordedAt: 1,
  events: [
    {
      _tag: 'ToolCallFinished' as const,
      runId: RunId.make('run'),
      toolCallId: ToolCallId.make('call'),
      outcome: { _tag: 'Completed' as const, content: preview },
    },
  ],
  lastOutput: { bytes: Buffer.from('Gate A6'), partial: false },
})

test('a failed link in a shared append rolls back only its own thread', () =>
  Effect.gen(function* () {
    const { path } = yield* storage

    using db = new Database(path)

    db.run(`CREATE TRIGGER refuse BEFORE INSERT ON thread_output_refs
      WHEN NEW.thread_id = 'refused' BEGIN SELECT RAISE(ABORT, 'refused'); END`)

    const results = yield* Effect.promise(() =>
      appendEvents(db, [write('refused'), write('kept')], async (connection) => {
        connection.run('BEGIN IMMEDIATE')
      }),
    )

    expect(results.value.map((result) => result._tag)).toEqual(['Rejected', 'Committed'])

    for (const table of ['thread_events', 'thread_output_refs', 'thread_tool_outputs']) {
      expect(db.query(`SELECT thread_id FROM ${table}`).values()).toEqual([['kept']])
    }
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise))
