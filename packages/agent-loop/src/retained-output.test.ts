import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { RunId, ToolCallId } from '@harness/contracts/ids'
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
import { threadDatabaseWorkers } from './thread-database.ts'
import { ThreadStore } from './thread-store.ts'
import { ToolOutputSpill } from './tool-output.ts'

const command = 'text("a".repeat(40000) + " Qu" + "artz " + "b".repeat(40000))'

const run = (filename: string) => {
  const provider = scriptedProvider([
    () => Stream.make(exec('first', command), exec('second', command), responseEnded('ToolUse')),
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

    const found = yield* store.queryLog(thread, restored, { search: 'Quartz', source: 'tool' })

    expect(found.events).toHaveLength(2)

    using db = new Database(path)

    const count = () => db.query('SELECT count(*) AS copies FROM thread_tool_outputs').get()

    expect(count()).toEqual({ copies: 1 })

    db.run("UPDATE thread_tool_outputs SET body = X'01'")

    expect(yield* store.evidence(thread, previews)).toEqual(previews)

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

test('evidence expands the newest results that fit the read budget and keeps older previews', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = join(yield* fs.makeTempDirectoryScoped(), 'budget.sqlite')
    const context = yield* Layer.build(ThreadStore.sqlite(path))
    const store = yield* ThreadStore.pipe(Effect.provide(context))

    const save = (call: string, text: string) =>
      store.append(
        thread,
        {
          _tag: 'ToolCallFinished',
          runId: RunId.make('run'),
          toolCallId: ToolCallId.make(call),
          outcome: {
            _tag: 'Completed',
            content: '[Output truncated. Could not save the full output.]',
          },
        },
        { bytes: Buffer.from(text), partial: false },
      )

    const older = yield* save('first', 'Older observation')
    const newer = yield* save('second', 'Newer observation')

    using db = new Database(path)

    db.run(
      `UPDATE thread_tool_outputs SET size = 33554432
        WHERE digest = (SELECT digest FROM thread_output_refs WHERE sequence = 1)`,
    )

    expect(yield* store.evidence(thread, [older, newer])).toMatchObject([
      {
        outcome: {
          _tag: 'Completed',
          content: '[Output truncated. Could not save the full output.]',
        },
      },
      { outcome: { _tag: 'Completed', content: 'Newer observation' } },
    ])
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise))
