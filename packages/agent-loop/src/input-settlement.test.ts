import { expect, test } from 'bun:test'

import { InputId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Deferred, Effect, Fiber, Function, Semaphore, TxReentrantLock } from 'effect'

import { testTool } from './agent-loop.fixture.ts'
import { scenario } from './resident-history.fixture.ts'
import { readInputReceiptEvents } from './thread-store.ts'
import { makeToolPipeline } from './tool-pipeline.ts'
import { ToolRegistry, ToolWorkingDirectory } from './tool-registry.ts'

const inputId = InputId.make('review')

const queued = {
  _tag: 'InputQueued',
  inputId,
  text: 'Review.',
  attachments: [],
  mentions: [],
  delivery: 'Interrupt',
} as const

const admission = (runId: RunId, account: string) => [
  { _tag: 'InputAccepted', inputId, runId } as const,
  { _tag: 'ProviderAccountBound', runId, account } as const,
]

test('losing a shared reply keeps a direct start durable without dispatch alongside guarded admissions', () =>
  scenario((store, database, delay) =>
    Effect.gen(function* () {
      const cancelled = ThreadId.make('cancelled')
      const stale = ThreadId.make('stale')
      const invalid = ThreadId.make('invalid')
      const valid = ThreadId.make('valid')
      const ids = [cancelled, stale, invalid, valid]
      const runId = RunId.make('stopped')
      const receipt = (id: ThreadId) => readInputReceiptEvents(database.filename, id, inputId)
      const hints: Array<ThreadId> = []

      for (const id of ids) {
        yield* store.append(id, queued)

        yield* store.readForRun(id)

        yield* database.subscribeHistory(id, () => hints.push(id))
      }

      const direct = ThreadId.make('direct')
      const call = ToolCallId.make('open')

      const run = {
        id: RunId.make('direct'),
        lock: yield* TxReentrantLock.make(),
        cancel: yield* Deferred.make<void>(),
      }

      let ran = false

      const tool = testTool('work', {
        lockMode: 'none',
        run: () => Effect.sync(() => (ran = true)),
      })

      const { open } = makeToolPipeline(
        store,
        ToolRegistry.make([tool]),
        ToolWorkingDirectory.fixed('/fixture'),
      )

      yield* store.appendBatch(direct, [queued, { _tag: 'InputAccepted', inputId, runId: run.id }])

      yield* store.readForRun(direct)

      yield* database.subscribeHistory(direct, () => hints.push(direct))

      delay.hold('Append')

      const fork = Effect.forkChild({ startImmediately: true })
      const blocker = yield* fork(store.append(ThreadId.make('other'), queued))
      const release = yield* delay.next
      const start = Function.flow(Effect.flip, fork)

      const stopped = yield* start(
        store.appendBatch(cancelled, [
          { _tag: 'InputAccepted', inputId, runId },
          { _tag: 'RunCancelled', runId },
        ]),
      )

      const opening = yield* start(
        Effect.flatten(
          open(
            direct,
            run,
            { _tag: 'ToolCall', name: 'work', arguments: {}, toolCallId: call },
            ResponseId.make('response'),
            Effect.succeed,
            Deferred.makeUnsafe<void>(),
            Semaphore.makeUnsafe(1),
          ),
        ),
      )

      const skipped = yield* start(
        store.appendBatch(stale, admission(RunId.make('stale'), 'one'), undefined, {
          threadId: cancelled,
          after: 1,
          tags: ['RunCancelled'],
        }),
      )

      const rejected = yield* start(
        store.appendBatch(invalid, admission(RunId.make('invalid'), '')),
      )

      const accepted = yield* start(store.appendBatch(valid, admission(RunId.make('valid'), 'two')))

      const waiting = yield* Effect.forEach(ids, receipt).pipe(
        Effect.onError(() => Effect.sync(release)),
      )

      release()

      delay.loseAppend('Close')

      yield* Fiber.join(blocker)

      const failures = yield* Fiber.joinAll([stopped, opening, skipped, rejected, accepted])

      expect(waiting.map((events) => events.map(({ _tag }) => _tag))).toEqual([
        ['InputQueued'],
        ['InputQueued'],
        ['InputQueued'],
        ['InputQueued'],
      ])

      expect(failures.map(({ operation }) => operation)).toEqual([
        'append',
        'append',
        'append',
        'append',
        'append',
      ])

      expect(ran).toBe(false)
      expect(hints).toEqual([])

      expect((yield* store.read(direct)).slice(2)).toMatchObject([
        { sequence: 3, _tag: 'ItemCompleted', item: { toolCallId: call } },
        { sequence: 4, _tag: 'ToolCallStarted', toolCallId: call },
      ])

      expect(yield* store.read(cancelled)).toMatchObject([
        { sequence: 1, _tag: 'InputQueued', inputId },
        { sequence: 2, _tag: 'InputAccepted', inputId, runId },
        { sequence: 3, _tag: 'RunCancelled', runId },
      ])

      expect(yield* store.read(valid)).toMatchObject([
        { sequence: 1, _tag: 'InputQueued', inputId },
        { sequence: 2, _tag: 'InputAccepted', inputId, runId: 'valid' },
        { sequence: 3, _tag: 'ProviderAccountBound', runId: 'valid', account: 'two' },
      ])

      expect(yield* Effect.forEach(ids, receipt)).toMatchObject([
        [{ sequence: 1 }, { sequence: 2, _tag: 'InputAccepted', runId }],
        [{ sequence: 1, _tag: 'InputQueued' }],
        [{ sequence: 1, _tag: 'InputQueued' }],
        [{ sequence: 1 }, { sequence: 2, _tag: 'InputAccepted', runId: 'valid' }],
      ])

      yield* store.appendBatch(invalid, admission(RunId.make('retry'), 'three'))

      expect(yield* receipt(invalid)).toMatchObject([
        { sequence: 1, _tag: 'InputQueued' },
        { sequence: 2, _tag: 'InputAccepted', runId: 'retry' },
      ])

      expect(hints).toEqual([invalid])
    }),
  ))
