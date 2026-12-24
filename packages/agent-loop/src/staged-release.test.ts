import { expect, test } from 'bun:test'

import { CellId, InputId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Context, Deferred, Effect, Fiber, Layer, Scope, TxReentrantLock } from 'effect'

import { observeRun, RunObserver } from '../../thread-runtime/src/run-observation.ts'
import { scriptedProvider, testTool } from './agent-loop.fixture.ts'
import type { WorkerInbound, WorkerResponse } from './database-protocol.ts'
import { stagedThreadScenario } from './staged-thread.fixture.ts'
import { ThreadStore } from './thread-store.ts'
import { makeToolPipeline } from './tool-pipeline.ts'
import { ToolRegistry, ToolWorkingDirectory } from './tool-registry.ts'

const thread = ThreadId.make('commands')
const runId = RunId.make('active')
const accepted = { _tag: 'InputAccepted', inputId: InputId.make('first'), runId } as const
const outside = { _tag: 'InputWithdrawn', inputId: InputId.make('late') } as const
const cellId = CellId.make('cell')
const start = { _tag: 'CellStarted', runId, cellId, toolCallId: ToolCallId.make('tool') } as const
const finish = { _tag: 'CellEnded', runId, cellId, status: 'Completed' } as const
const flag = () => new SharedArrayBuffer(4)

test('an outside batch waiting behind a rejected flight is sent once after settlement; the run stays failed', () =>
  stagedThreadScenario((store, db, storage) =>
    Effect.gen(function* () {
      const observed: Array<number> = []
      const go = Deferred.makeUnsafe<void>()

      const waiting = yield* Effect.forkChild(
        Effect.andThen(Deferred.await(go), store.appendBatch(thread, [outside])),
      )

      yield* store.own(thread, (event) => observed.push(event.sequence))

      db.run(
        "CREATE TRIGGER reject BEFORE INSERT ON thread_events WHEN json_extract(NEW.payload,'$._tag')='InputAccepted' BEGIN SELECT RAISE(ABORT,'reject'); END",
      )

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* storage.writer.sql.reserve

          yield* store.stage(thread, [accepted])

          yield* Effect.yieldNow

          yield* store.stage(thread, [start])

          yield* Deferred.succeed(go, undefined)

          yield* Effect.yieldNow

          expect(waiting.pollUnsafe()).toBeUndefined()
        }),
      )

      const saved = yield* Fiber.join(waiting)
      const failure = yield* Effect.flip(store.settle(thread))

      expect(yield* Effect.flip(store.append(thread, outside))).toBe(failure)
      expect(yield* Effect.flip(store.stage(thread, [outside]))).toBe(failure)
      expect(saved).toMatchObject([{ ...outside, sequence: 1 }])
      expect(yield* store.read(thread)).toEqual(saved)
      expect(observed).toEqual([1])

      const stops: Array<string> = []

      yield* store.recover(
        thread,
        Effect.match(store.settle(thread), {
          onSuccess: () => {
            stops.push('healthy')
          },
          onFailure: () => {
            stops.push('failed')
          },
        }),
      )

      expect(stops).toEqual(['failed'])
      expect(yield* store.settle(thread)).toBe(false)
      expect(yield* store.readForRun(thread)).toEqual(saved)
    }),
  ))

test.each([
  { mode: 'lost', saved: ['InputWithdrawn'] },
  { mode: 'rejected', saved: [] },
] as const)(
  'an outside batch with a $mode reply is not retried and spares the run',
  ({ mode, saved }) => {
    let sends = 0
    let lost = false
    const sent = Deferred.makeUnsafe<void>()

    class Writer extends Worker {
      override postMessage(request: WorkerInbound) {
        if (request._tag === 'Append') {
          sends++

          Deferred.doneUnsafe(sent, Effect.void)
        }

        super.postMessage(request)
      }
    }

    return stagedThreadScenario(
      (store, db) =>
        Effect.gen(function* () {
          const go = Deferred.makeUnsafe<void>()

          const command = yield* Effect.forkChild(
            Effect.exit(Effect.andThen(Deferred.await(go), store.append(thread, outside))),
          )

          if (mode === 'rejected') {
            db.run(
              "CREATE TRIGGER reject BEFORE INSERT ON thread_events WHEN json_extract(NEW.payload,'$._tag')='InputWithdrawn' BEGIN SELECT RAISE(ABORT,'reject'); END",
            )
          }

          yield* store.own(thread)

          yield* Deferred.succeed(go, undefined)

          yield* Deferred.await(sent)

          expect(yield* store.settle(thread)).toBe(true)
          expect((yield* Fiber.join(command))._tag).toBe('Failure')
          expect(sends).toBe(1)

          yield* store.stage(thread, [accepted])

          expect(yield* store.settle(thread)).toBe(true)

          const history = yield* store.readForRun(thread)

          expect(history.map((event) => event._tag)).toEqual([...saved, 'InputAccepted'])
          expect(yield* store.settle(thread)).toBe(false)

          expect(yield* store.read(thread)).toEqual(history)
        }),
      (url, readonly) => {
        if (readonly) {
          return new Worker(url)
        }

        const worker = new Writer(url)

        worker.addEventListener('message', (event: MessageEvent<WorkerResponse>) => {
          if (mode === 'lost' && !lost && event.data._tag === 'Append') {
            lost = true

            event.stopImmediatePropagation()

            worker.terminate()
          }
        })

        return worker
      },
    )
  },
)

test('a cancellation that never commits does not interrupt a completing cell', () =>
  stagedThreadScenario((store, db) =>
    Effect.gen(function* () {
      const go = Deferred.makeUnsafe<void>()

      const command = yield* Effect.forkChild(
        Effect.exit(
          Effect.andThen(Deferred.await(go), store.append(thread, { _tag: 'RunCancelled', runId })),
        ),
      )

      db.run(
        "CREATE TRIGGER reject BEFORE INSERT ON thread_events WHEN json_extract(NEW.payload,'$._tag')='RunCancelled' BEGIN SELECT RAISE(ABORT,'reject'); END",
      )

      yield* store.own(thread)

      yield* store.stage(thread, [accepted, start])

      yield* Deferred.succeed(go, undefined)

      expect((yield* Fiber.join(command))._tag).toBe('Failure')

      expect(yield* store.stageCellEnd(thread, finish, [], flag())).toMatchObject({
        sequence: 3,
        status: 'Completed',
      })

      yield* store.settle(thread)

      expect((yield* store.read(thread)).map((event) => event._tag)).toEqual([
        'InputAccepted',
        'CellStarted',
        'CellEnded',
      ])
    }),
  ))

const call = {
  _tag: 'ToolCallStarted',
  runId,
  toolCallId: ToolCallId.make('nested'),
  nested: { cellId, line: 1, name: 'mark', arguments: {} },
} as const

test.each([
  {
    from: 'outside',
    kind: 'append',
    result: 'Success',
    expected: ['InputAccepted', 'InputWithdrawn'],
  },
  {
    from: 'outside',
    kind: 'startCell',
    result: 'Success',
    expected: ['InputAccepted', 'CellStarted'],
  },
  {
    from: 'outside',
    kind: 'commitCell',
    result: 'Success',
    expected: ['InputAccepted', 'CellStarted', 'CellEnded'],
  },
  { from: 'run', kind: 'append', result: 'Success', expected: ['InputAccepted', 'InputWithdrawn'] },
  { from: 'run', kind: 'stage', result: 'Success', expected: ['InputAccepted', 'InputWithdrawn'] },
  {
    from: 'run',
    kind: 'stageCall',
    result: 'Success',
    expected: ['InputAccepted', 'ToolCallStarted'],
  },
  {
    from: 'run',
    kind: 'stageCellStart',
    result: 'Success',
    expected: ['InputAccepted', 'CellStarted'],
  },
  {
    from: 'run',
    kind: 'stageCellEnd',
    result: 'Success',
    expected: ['InputAccepted', 'CellStarted', 'CellEnded'],
  },
  { from: 'run', kind: 'tryEnd', result: 'Failure', expected: ['InputAccepted'] },
] as const)(
  '$kind from the $from racing scope release follows the prefix; only a conditional end is refused',
  ({ from, kind, result, expected }) =>
    stagedThreadScenario((store, db, storage) =>
      Effect.gen(function* () {
        const observed: Array<string> = []
        const closing = Deferred.makeUnsafe<void>()
        const go = Deferred.makeUnsafe<void>()
        const ends = kind === 'commitCell' || kind === 'stageCellEnd'

        const write = () => {
          switch (kind) {
            case 'append':
              return Effect.asVoid(store.append(thread, outside))
            case 'stage':
              return Effect.asVoid(store.stage(thread, [outside]))
            case 'stageCall':
              return Effect.flatMap(store.stageCall(thread, call), Deferred.await)
            case 'startCell':
            case 'stageCellStart':
              return Effect.asVoid(store[kind](thread, start))
            case 'commitCell':
            case 'stageCellEnd':
              return Effect.asVoid(store[kind](thread, finish, [['key', '1']], flag()))
            case 'tryEnd':
              return Effect.asVoid(store.tryEnd(thread, [{ _tag: 'RunEnded', runId }]))
          }
        }

        const race = Effect.forkChild(
          Effect.exit(Effect.andThen(Deferred.await(go), Effect.suspend(write))),
        )

        const outsider = from === 'outside' ? yield* race : undefined

        const owner = yield* Effect.scoped(
          Effect.gen(function* () {
            yield* storage.writer.sql.reserve

            const owner = yield* Effect.forkChild(
              Effect.gen(function* () {
                const late = yield* Effect.scoped(
                  Effect.gen(function* () {
                    yield* store.own(thread, (event) => observed.push(event._tag))

                    yield* store.stage(thread, ends ? [accepted, start] : [accepted])

                    const fiber = outsider ?? (yield* race)

                    yield* Deferred.succeed(closing, undefined)

                    return fiber
                  }),
                )

                return yield* Fiber.join(late)
              }),
            )

            yield* Deferred.await(closing)

            yield* Effect.yieldNow

            yield* Deferred.succeed(go, undefined)

            yield* Effect.yieldNow

            expect(owner.pollUnsafe()).toBeUndefined()
            expect(observed).toEqual([])

            return owner
          }),
        )

        expect((yield* Fiber.join(owner))._tag).toBe(result)
        expect(observed).toEqual([...expected])
        expect((yield* store.read(thread)).map((event) => event._tag)).toEqual([...expected])

        expect(db.query('SELECT entries FROM thread_cell_values').values()).toEqual(
          ends ? [['[["key","1"]]']] : [],
        )
      }),
    ),
)

test('a nested tool that waits for its lock never runs after release loses its start', () =>
  stagedThreadScenario((store, db) =>
    Effect.gen(function* () {
      const launches: Array<string> = []
      const free = Deferred.makeUnsafe<void>()

      const run = {
        id: runId,
        authorize: store.isRunActive(thread, runId),
        lock: yield* TxReentrantLock.make(),
        cancel: Deferred.makeUnsafe<void>(),
      }

      const mark = testTool('mark', {
        lockMode: 'exclusive',
        run: () => Effect.sync(() => launches.push('mark')),
      })

      const nested = makeToolPipeline(
        store,
        ToolRegistry.make([mark]),
        ToolWorkingDirectory.fixed('/fixture'),
      )

      yield* Effect.forkChild(TxReentrantLock.withWriteLock(run.lock, Deferred.await(free)), {
        startImmediately: true,
      })

      db.run(
        "CREATE TRIGGER refuse BEFORE INSERT ON thread_events WHEN json_extract(NEW.payload,'$.nested.name')='mark' BEGIN SELECT RAISE(ABORT,'refused'); END",
      )

      const calling = yield* Effect.scoped(
        Effect.gen(function* () {
          yield* store.own(thread)

          yield* store.append(thread, accepted)

          return yield* Effect.forkChild(
            Effect.result(
              nested(thread, run, {
                toolCallId: call.toolCallId,
                name: 'mark',
                arguments: {},
                nested: { cellId, line: 1 },
              }),
            ),
            { startImmediately: true },
          )
        }),
      )

      db.run('DROP TRIGGER refuse')

      yield* Deferred.succeed(free, undefined)

      expect(yield* Fiber.join(calling)).toMatchObject({
        _tag: 'Failure',
        failure: { _tag: 'ThreadStoreError' },
      })

      expect(launches).toEqual([])
      expect(yield* store.read(thread)).toMatchObject([accepted])
    }),
  ))

test('a result that waits behind release is refused when the start of its call is lost', () =>
  stagedThreadScenario((store, db, storage) =>
    Effect.gen(function* () {
      const closing = Deferred.makeUnsafe<void>()

      db.run(
        "CREATE TRIGGER refuse BEFORE INSERT ON thread_events WHEN json_extract(NEW.payload,'$._tag')='ToolCallStarted' BEGIN SELECT RAISE(ABORT,'refused'); END",
      )

      const late = yield* Effect.scoped(
        Effect.gen(function* () {
          yield* storage.writer.sql.reserve

          yield* Effect.forkChild(
            Effect.scoped(
              Effect.gen(function* () {
                yield* store.own(thread)

                yield* store.stageCall(thread, call)

                yield* Deferred.succeed(closing, undefined)
              }),
            ),
          )

          yield* Deferred.await(closing)

          yield* Effect.yieldNow

          return yield* Effect.forkChild(
            Effect.exit(
              store.stage(thread, [
                {
                  _tag: 'ToolCallFinished',
                  runId,
                  toolCallId: call.toolCallId,
                  nested: { cellId, line: 1 },
                  outcome: { _tag: 'Completed', content: 'done' },
                },
              ]),
            ),
            { startImmediately: true },
          )
        }),
      )

      expect((yield* Fiber.join(late))._tag).toBe('Failure')
      expect(yield* store.read(thread)).toEqual([])
    }),
  ))

test('an append that waits while a run takes ownership is observed once', () =>
  stagedThreadScenario((base, _db, storage) =>
    Effect.gen(function* () {
      const observed: Array<number> = []
      const scope = yield* Effect.scope

      const observer = Layer.succeed(RunObserver, (output) => {
        if (output._tag === 'EventAppended') {
          observed.push(output.event.sequence)
        }
      })

      const context = yield* Layer.build(
        observeRun.pipe(
          Layer.provide([Layer.succeed(ThreadStore, base), scriptedProvider([]).layer, observer]),
        ),
      )

      const store = Context.get(context, ThreadStore)

      const appends = yield* Effect.scoped(
        Effect.gen(function* () {
          yield* storage.writer.sql.reserve

          const appends = yield* Effect.replicateEffect(
            Effect.forkChild(store.append(thread, outside), { startImmediately: true }),
            2,
          )

          yield* Scope.provide(store.own(thread), scope)

          return appends
        }),
      )

      yield* Fiber.joinAll(appends)

      expect(observed).toEqual([1, 2])
    }),
  ))

test('healthy recovery stops at once and does not discard the resident view or its pending events', () =>
  stagedThreadScenario((store, _db, storage) =>
    Effect.gen(function* () {
      yield* store.own(thread)

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* storage.writer.sql.reserve

          yield* store.stage(thread, [accepted])

          const before = yield* store.readForRun(thread)

          yield* store.recover(thread)

          const pending = yield* Effect.forkChild(store.readForRun(thread), {
            startImmediately: true,
          })

          expect(pending.pollUnsafe()?._tag).toBe('Success')
          expect(yield* Fiber.join(pending)).toBe(before)

          yield* Effect.forkChild(store.append(thread, outside), { startImmediately: true })

          let stopped = false

          const stopping = yield* Effect.forkChild(
            store.recover(
              thread,
              Effect.sync(() => {
                stopped = true
              }),
            ),
            { startImmediately: true },
          )

          expect(stopped).toBe(true)
          expect(stopping.pollUnsafe()?._tag).toBe('Success')
        }),
      )

      yield* store.settle(thread)

      expect(yield* store.read(thread)).toMatchObject([{ ...accepted, sequence: 1 }, outside])
    }),
  ))
