import { expect, test } from 'bun:test'

import { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import { Effect, Fiber, Function } from 'effect'

import { scenario } from './resident-history.fixture.ts'
import { readInputReceiptEvents } from './thread-store.ts'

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

test('losing a shared reply recovers each admission independently and preserves the earlier cancellation guard', () =>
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

      const failures = yield* Fiber.joinAll([stopped, skipped, rejected, accepted])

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
      ])

      expect(hints).toEqual([])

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
