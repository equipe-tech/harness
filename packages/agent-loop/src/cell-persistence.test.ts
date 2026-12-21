import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { CellId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Deferred, Effect, FileSystem, Layer } from 'effect'
import type { Scope } from 'effect'

import { CodeModeCells } from './code-mode-cells.ts'
import type { CellOwner } from './code-mode-cells.ts'
import { recoverRun } from './run-cancellation.ts'
import { serverDatabase, threadDatabaseWorkers } from './thread-database.ts'
import { ThreadStore } from './thread-store.ts'
import { installWorkspaceJournal } from './workspace-change-journal.ts'

const owner = { threadId: ThreadId.make('first'), runId: RunId.make('run') }
const nextRun = { ...owner, runId: RunId.make('next') }
const other = { ...owner, threadId: ThreadId.make('other') }
const wait = { yieldRequested: Effect.never, yieldTimeMs: Infinity }

const start = (source: string, scope: CellOwner = owner) => ({
  ...scope,
  toolCallId: ToolCallId.make(crypto.randomUUID()),
  source,
  tools: [],
  invoke: () => Effect.die('Unexpected nested tool call.'),
})

const execute = Effect.fnUntraced(function* (source: string, scope: CellOwner = owner) {
  const cells = yield* CodeModeCells
  const id = yield* cells.start(start(source, scope))

  return yield* cells.observe(scope, id, wait)
})

const suspended = Effect.fnUntraced(function* (source: string) {
  const cells = yield* CodeModeCells
  const entered = yield* Deferred.make<void>()
  const release = yield* Deferred.make<void>()

  const id = yield* cells.start({
    ...start(source),
    tools: [{ name: 'hold', help: '' }],
    invoke: () =>
      Deferred.succeed(entered, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
        Effect.as({ _tag: 'Completed', content: null } as const),
      ),
  })

  yield* Deferred.await(entered)

  return { id, release: Deferred.succeed(release, undefined) }
})

const services = (filename: string) =>
  CodeModeCells.layer.pipe(Layer.provideMerge(ThreadStore.sqlite(filename)))

const run = <A, E>(program: Effect.Effect<A, E, CodeModeCells | ThreadStore>) =>
  program.pipe(
    Effect.provide(services(':memory:')),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

const withDatabase = <A, E>(program: (filename: string) => Effect.Effect<A, E, Scope.Scope>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped()

    return yield* program(join(directory, 'threads.sqlite'))
  }).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

test('a nested cell completion wakes history readers only after the outer commit is visible', () =>
  withDatabase((filename) =>
    Effect.gen(function* () {
      const store = yield* ThreadStore
      const database = yield* serverDatabase(filename)

      if (!database) {
        return yield* Effect.die('Expected the worker-backed database.')
      }

      const { threadId, runId } = owner
      const cellId = CellId.make('nested')

      yield* store.startCell(threadId, {
        _tag: 'CellStarted',
        runId,
        cellId,
        toolCallId: ToolCallId.make('nested'),
      })

      using reader = new Database(filename, { readonly: true })

      const latest = reader.query(`
        SELECT sequence, json_extract(payload, '$._tag'), json_extract(payload, '$.status')
        FROM thread_events WHERE thread_id = ? ORDER BY sequence DESC LIMIT 1
      `)

      const seen: Array<unknown> = []

      yield* database.subscribeHistory(threadId, () => seen.push(latest.values(threadId)[0]))

      yield* database.writer.sql.withTransaction(
        Effect.gen(function* () {
          yield* store.commitCell(
            threadId,
            { _tag: 'CellEnded', status: 'Completed', runId, cellId },
            [],
            new SharedArrayBuffer(4),
          )

          expect(seen).toEqual([])
        }),
      )

      expect(seen).toEqual([[2, 'CellEnded', 'Completed']])
    }).pipe(
      Effect.provide(ThreadStore.sqlite(filename)),
      Effect.provide(threadDatabaseWorkers(filename)),
    ),
  ))

test('a cell inside an outer transaction sees pending values and publishes nothing on rollback', () =>
  withDatabase((filename) =>
    Effect.gen(function* () {
      const store = yield* ThreadStore
      const database = yield* serverDatabase(filename)

      if (!database) {
        return yield* Effect.die('Expected the worker-backed database.')
      }

      const { sql } = database.writer
      const { threadId, runId } = owner
      const cellId = CellId.make('nested')
      const notifications: Array<string> = []

      yield* database.subscribeHistory(threadId, () => notifications.push('history'))

      const result = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`INSERT INTO thread_cell_values VALUES (${threadId}, '[["answer","42"]]')`

            const { snapshot } = yield* store.startCell(threadId, {
              _tag: 'CellStarted',
              runId,
              cellId,
              toolCallId: ToolCallId.make('nested'),
            })

            const saved = yield* store.commitCell(
              threadId,
              { _tag: 'CellEnded', status: 'Completed', runId, cellId },
              [['answer', '43']],
              new SharedArrayBuffer(4),
            )

            const rows = yield* sql`SELECT entries FROM thread_cell_values`

            return yield* Effect.fail({ snapshot, sequence: saved.sequence, rows })
          }),
        )
        .pipe(Effect.flip)

      expect(result).toEqual({
        snapshot: [['answer', '42']],
        sequence: 2,
        rows: [{ entries: '[["answer","43"]]' }],
      })

      expect(yield* store.read(threadId)).toEqual([])

      expect(yield* sql`SELECT * FROM thread_cell_values`).toEqual([])

      expect(notifications).toEqual([])
    }).pipe(
      Effect.provide(ThreadStore.sqlite(filename)),
      Effect.provide(threadDatabaseWorkers(filename)),
    ),
  ))

test('keeps detached JSON across a reopen without publishing it in cell output or history', () =>
  withDatabase((filename) =>
    Effect.gen(function* () {
      const stored = yield* execute(`
        const value = JSON.parse('{"__proto__":{"n":7},"items":[{"id":"private-value"}]}');
        const returned = store("__proto__", value);
        value.items[0].id = "changed";
        const copy = load("__proto__");
        copy.items[0].id = "changed again";
        text([returned === undefined, load("__proto__").items[0].id === "private-value"]);
        store("constructor", false);
        store("constructor", null);
      `).pipe(Effect.provide(services(filename)), Effect.provide(threadDatabaseWorkers(filename)))

      expect(stored).toEqual({
        cellId: stored.cellId,
        state: { _tag: 'Completed' },
        output: '[true,true]',
      })

      const loaded = yield* execute(
        `
        const value = load("__proto__");
        [value.__proto__.n, value.items[0].id, load("constructor"), load("missing") === undefined]
      `,
        nextRun,
      ).pipe(Effect.provide(services(filename)))

      expect(loaded.state).toEqual({ _tag: 'Completed', value: '[7,"private-value",null,true]' })

      const isolated = yield* execute('load("__proto__") === undefined', other).pipe(
        Effect.provide(services(filename)),
      )

      expect(isolated.state).toEqual({ _tag: 'Completed', value: 'true' })

      using db = new Database(filename)
      const saved = db.query('SELECT payload FROM thread_events').values()

      expect(JSON.stringify(saved)).not.toContain('private-value')

      db.run('DELETE FROM thread_events WHERE thread_id = ?', [owner.threadId])

      const deleted = yield* execute('load("__proto__") === undefined').pipe(
        Effect.provide(services(filename)),
      )

      expect(deleted.state).toEqual({ _tag: 'Completed', value: 'true' })
    }),
  ))

test('rejects non-JSON values and oversize UTF-8 keys and values without changing a staged value', () =>
  run(
    Effect.gen(function* () {
      const rejected = yield* execute(`
        const cyclic = {};
        cyclic.self = cyclic;
        const invalid = [
          () => 1, NaN, { n: Infinity }, 1n, Symbol(), cyclic, [undefined], Array(2),
          { run() {} }, new Map(), new Date(), { get x() { return 1 } }, { toJSON() { return 1 } },
          "é".repeat(131071) + "!"
        ];
        store("x", 17);
        const results = invalid.map(value => {
          try { store("x", value); return false } catch { return load("x") === 17 }
        });
        const keys = ["", 1, "é".repeat(129), "a\\u0000b", "\\ud800"];
        const badKeys = keys.map(key => {
          try { store(key, 1); return false } catch { return true }
        });
        store("📘", "book");
        store("é".repeat(128), "é".repeat(131071));
        [results.every(Boolean), badKeys.every(Boolean), load("é".repeat(128)).length, load("📘")]
      `)

      expect(rejected.state).toEqual({ _tag: 'Completed', value: '[true,true,131071,"book"]' })

      const overflow = yield* execute('store("x", 18); store("y", "é".repeat(131071) + "!")')

      expect(overflow.state._tag).toBe('Failed')

      expect((yield* execute('[load("x"), load("y") === undefined]')).state).toEqual({
        _tag: 'Completed',
        value: '[17,true]',
      })
    }),
  ))

test('commits explicit deletions in order without confusing null, missing arguments or failed cells', () =>
  run(
    Effect.gen(function* () {
      const cells = yield* CodeModeCells

      yield* execute('store("drop", 1); store("keep", null)')

      const pending = yield* suspended(`
        await tools.hold({});
        store("drop", undefined);
        store("missing", undefined);
        [load("drop") === undefined, load("keep") === null]
      `)

      expect((yield* execute('store("keep")')).state._tag).toBe('Failed')
      expect((yield* execute('store("keep", undefined); throw Error()')).state._tag).toBe('Failed')

      const concurrent = yield* execute(`
        store("missing", 3);
        ["zero", "other"].forEach(store);
        [load("drop"), load("keep") === null]
      `)

      expect(concurrent.state).toEqual({ _tag: 'Completed', value: '[1,true]' })

      yield* pending.release

      expect((yield* cells.observe(owner, pending.id, wait)).state).toEqual({
        _tag: 'Completed',
        value: '[true,true]',
      })

      const result = yield* execute(`
        [load("drop") === undefined, load("missing") === undefined, load("other"), load("keep") === null]
      `)

      expect(result.state).toEqual({ _tag: 'Completed', value: '[true,true,1,true]' })
    }),
  ))

test('reclaims the key budget inside a cell and persists a full replacement', () =>
  run(
    Effect.gen(function* () {
      yield* execute('for (let i=0; i<1024; i++) store("a"+i,i)')

      const replaced = yield* execute(`
        for (let i=0; i<1024; i++) {
          store("a"+i,undefined);
          store("b"+i,i);
        }
        store("b0", undefined);
        store("b0", null);
      `)

      expect(replaced.state).toEqual({ _tag: 'Completed' })

      const result = yield* execute('[load("a0")===undefined,load("b0")===null,load("b1023")]')

      expect(result.state).toEqual({ _tag: 'Completed', value: '[true,true,1023]' })
    }),
  ))

test('keeps the start snapshot across a yield and merges only writes in terminal commit order', () =>
  run(
    Effect.gen(function* () {
      const cells = yield* CodeModeCells

      yield* execute('store("same", 0); store("right", 5)')

      const first = yield* suspended(`
        store("left", 11);
        store("same", load("same"));
        await tools.hold({});
        [load("right"), load("left"), load("same")]
      `)

      const yielded = yield* cells.observe(owner, first.id, {
        ...wait,
        yieldRequested: Effect.void,
      })

      expect(yielded.state).toEqual({ _tag: 'Yielded' })

      const second = yield* execute(`
        store("right", 22);
        store("same", 1);
        load("left") === undefined
      `)

      expect(second.state).toEqual({ _tag: 'Completed', value: 'true' })

      expect((yield* execute('load("same")')).state).toEqual({ _tag: 'Completed', value: '1' })

      yield* first.release

      const last = yield* cells.observe(owner, first.id, wait)

      expect(last.state).toEqual({ _tag: 'Completed', value: '[5,11,0]' })

      expect((yield* execute('[load("left"),load("right"),load("same")]')).state).toEqual({
        _tag: 'Completed',
        value: '[11,22,0]',
      })
    }),
  ))

test('rejects a whole write set when another cell fills the thread byte budget', () =>
  run(
    Effect.gen(function* () {
      const cells = yield* CodeModeCells
      const store = yield* ThreadStore

      const pending = yield* suspended(`
        store("a", "z".repeat(262142));
        store("extra", true);
        await tools.hold({})
      `)

      const fill = yield* execute(`
        for (const key of ["a","b","c"]) store(key, "é".repeat(131071));
        store("d", "x".repeat(262138));
      `)

      expect(fill.state).toEqual({ _tag: 'Completed' })

      yield* pending.release

      const failed = yield* cells.observe(owner, pending.id, wait)

      expect(failed.state._tag).toBe('Failed')

      expect((yield* store.read(owner.threadId)).at(-1)).toMatchObject({
        _tag: 'CellEnded',
        cellId: pending.id,
        status: 'Failed',
      })

      const rejected = yield* execute(`
        let caught = false;
        try { store("d", load("d") + "!") } catch (error) { caught = error instanceof RangeError }
        [caught, load("d").length]
      `)

      expect(rejected.state).toEqual({ _tag: 'Completed', value: '[true,262138]' })

      expect(
        (yield* execute('[load("a")[0], load("d").length, load("extra") === undefined]')).state,
      ).toEqual({ _tag: 'Completed', value: '["é",262138,true]' })
    }),
  ))

test('discards writes on exceptions, termination and a cancellation already committed before shutdown', () =>
  run(
    Effect.gen(function* () {
      const cells = yield* CodeModeCells
      const store = yield* ThreadStore
      const failed = yield* execute('store("error", 1); throw new Error("stop")')

      expect(failed.state._tag).toBe('Failed')

      const killed = yield* suspended('store("terminate", 2); await tools.hold({})')
      const result = yield* cells.observe(owner, killed.id, { ...wait, terminate: true })

      expect(result.state).toEqual({ _tag: 'Interrupted', reason: 'Terminated' })

      const pending = yield* suspended('store("cancel", 3); await tools.hold({})')
      const readOnly = yield* suspended('await tools.hold({}); "discard this result"')

      yield* store.append(owner.threadId, { _tag: 'RunCancelled', runId: owner.runId })

      yield* pending.release

      const cancelled = yield* cells.observe(owner, pending.id, wait)

      expect(cancelled.state._tag).toBe('Interrupted')

      yield* readOnly.release

      expect((yield* cells.observe(owner, readOnly.id, wait)).state).toEqual({
        _tag: 'Interrupted',
        reason: 'Interrupted',
      })

      expect((yield* store.read(owner.threadId)).at(-1)).toMatchObject({
        _tag: 'CellEnded',
        cellId: readOnly.id,
        status: 'Interrupted',
      })

      const read = yield* execute(
        '["error","terminate","cancel"].every(key => load(key) === undefined)',
        nextRun,
      )

      expect(read.state).toEqual({ _tag: 'Completed', value: 'true' })
    }),
  ))

test('refuses a late worker result after recovery already retired its cell', () =>
  run(
    Effect.gen(function* () {
      const cells = yield* CodeModeCells
      const store = yield* ThreadStore
      const pending = yield* suspended('store("lost", 1); await tools.hold({})')

      yield* recoverRun(store, owner.threadId, yield* store.read(owner.threadId))

      yield* pending.release

      const rejected = yield* Effect.flip(cells.observe(owner, pending.id, wait))

      expect(rejected._tag).toBe('ToolFailure')

      expect(yield* store.read(owner.threadId)).toMatchObject([
        { _tag: 'CellStarted', cellId: pending.id },
        { _tag: 'CellEnded', cellId: pending.id, status: 'InterruptedByRestart' },
      ])

      expect((yield* execute('load("lost") === undefined')).state).toEqual({
        _tag: 'Completed',
        value: 'true',
      })
    }),
  ))

test('upgrades existing history and notifies readers only after cell writes become visible', () =>
  withDatabase((filename) =>
    Effect.gen(function* () {
      const saved = yield* Effect.gen(function* () {
        const store = yield* ThreadStore
        const database = yield* serverDatabase(filename)

        if (!database) {
          return yield* Effect.die('Expected the worker-backed database.')
        }

        const event = yield* store.append(owner.threadId, { _tag: 'RunEnded', runId: owner.runId })

        yield* database.writer.sql`DROP TRIGGER thread_cell_values_delete`

        yield* database.writer.sql`DROP INDEX thread_events_cell_lifecycle`

        yield* database.writer.sql`DROP TABLE thread_cell_values`

        yield* installWorkspaceJournal(database.writer.sql)

        return event
      }).pipe(
        Effect.provide(ThreadStore.sqlite(filename)),
        Effect.provide(threadDatabaseWorkers(filename)),
      )

      using db = new Database(filename, { readonly: true })

      yield* Effect.gen(function* () {
        const database = yield* serverDatabase(filename)
        const store = yield* ThreadStore

        if (!database) {
          return yield* Effect.die('Expected the worker-backed database.')
        }

        expect(yield* store.read(owner.threadId)).toEqual([saved])

        const latest = db.query(`
          SELECT json_extract(e.payload, '$._tag'), json_extract(v.entries, '$[0][1]')
          FROM thread_events e LEFT JOIN thread_cell_values v USING(thread_id)
          WHERE e.thread_id = ? ORDER BY sequence DESC LIMIT 1
        `)

        const seen: Array<unknown> = []

        yield* database.subscribeHistory(owner.threadId, () =>
          seen.push(latest.values(owner.threadId)),
        )

        const written = yield* execute('store("answer", 42)', nextRun)

        expect(written.state).toEqual({ _tag: 'Completed' })
        expect(seen).toEqual([[['CellStarted', null]], [['CellEnded', '42']]])

        const loaded = yield* execute('load("answer")', nextRun)

        expect(loaded.state).toEqual({ _tag: 'Completed', value: '42' })
      }).pipe(Effect.provide(services(filename)), Effect.provide(threadDatabaseWorkers(filename)))
    }),
  ))

test('rejects a corrupt snapshot before starting another cell and preserves the stored bytes', () =>
  withDatabase((filename) =>
    Effect.gen(function* () {
      yield* execute('store("good", 1)').pipe(Effect.provide(services(filename)))

      using db = new Database(filename)
      const corrupt = '[["good","not-json"]]'

      db.run('UPDATE thread_cell_values SET entries = ?', [corrupt])

      const failed = yield* execute('store("good", 2)').pipe(
        Effect.flip,
        Effect.provide(services(filename)),
      )

      expect(failed._tag).toBe('ToolFailure')
      expect(JSON.stringify(failed)).not.toContain('not-json')
      expect(db.query('SELECT entries FROM thread_cell_values').values()).toEqual([[corrupt]])
      expect(db.query('SELECT MAX(sequence) FROM thread_events').values()).toEqual([[2]])
    }),
  ))

test('rolls back writes with a refused CellEnded and recovers without replaying the cell', () =>
  withDatabase((filename) =>
    Effect.gen(function* () {
      const invocations: Array<string> = []

      const failed = yield* Effect.gen(function* () {
        const cells = yield* CodeModeCells
        const database = yield* serverDatabase(filename)
        const notifications: Array<string> = []

        if (!database) {
          return yield* Effect.die('Expected the worker-backed database.')
        }

        yield* database.subscribeHistory(owner.threadId, () => notifications.push('history'))

        yield* database.writer.sql`
          CREATE TRIGGER reject_cell BEFORE INSERT ON thread_events
          WHEN json_extract(NEW.payload, '$._tag') = 'CellEnded'
          BEGIN SELECT RAISE(ABORT, 'refused terminal event'); END
        `

        const id = yield* cells.start({
          ...start('store("lost", await tools.mark({}))'),
          tools: [{ name: 'mark', help: '' }],
          invoke: () =>
            Effect.sync(() => {
              invocations.push('mark')

              return { _tag: 'Completed', content: 'uncommitted' } as const
            }),
        })

        const error = yield* Effect.flip(cells.observe(owner, id, wait))

        expect(yield* cells.hasRun(owner)).toBe(false)

        yield* database.writer.sql`DROP TRIGGER reject_cell`

        return { id, error, notifications }
      }).pipe(Effect.provide(services(filename)), Effect.provide(threadDatabaseWorkers(filename)))

      expect(failed.error._tag).toBe('ToolFailure')
      expect(failed.notifications).toEqual(['history'])

      const recovered = yield* Effect.gen(function* () {
        const store = yield* ThreadStore
        const saved = yield* store.read(owner.threadId)
        const events = yield* recoverRun(store, owner.threadId, saved)
        const observed = yield* execute('load("lost") === undefined')

        return { saved, events, observed }
      }).pipe(Effect.provide(services(filename)))

      expect(recovered.saved).toMatchObject([{ _tag: 'CellStarted', cellId: failed.id }])

      expect(recovered.events).toMatchObject([
        { _tag: 'CellEnded', cellId: failed.id, status: 'InterruptedByRestart' },
      ])

      expect(recovered.observed.state).toEqual({ _tag: 'Completed', value: 'true' })
      expect(invocations).toEqual(['mark'])
    }),
  ))
