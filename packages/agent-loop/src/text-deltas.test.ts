import { expect, test } from 'bun:test'

import { ResponseId, RunId, ThreadId } from '@harness/contracts/ids'
import { Effect, Fiber, Stream } from 'effect'

import { makeTextDeltas } from './text-deltas.ts'

test('keeps the live feed open for other readers when the first subscriber leaves', () => {
  const source = {
    threadId: ThreadId.make('thread'),
    runId: RunId.make('run'),
    responseId: ResponseId.make('response'),
  }

  const result = Effect.gen(function* () {
    const { stream, publish } = yield* makeTextDeltas

    const read = (count: number) =>
      stream.pipe(
        Stream.take(count),
        Stream.runCollect,
        Effect.forkScoped({ startImmediately: true }),
      )

    yield* publish(source, 'before')

    const first = yield* read(1)
    const both = yield* read(2)

    yield* publish(source, 'first')

    const early = yield* Fiber.join(first)
    const late = yield* read(1)

    yield* publish(source, 'second')

    return { early, both: yield* Fiber.join(both), late: yield* Fiber.join(late) }
  }).pipe(Effect.scoped, Effect.runSync)

  const first = { ...source, text: 'first' }
  const second = { ...source, text: 'second' }

  expect(result).toEqual({ early: [first], both: [first, second], late: [second] })
})
