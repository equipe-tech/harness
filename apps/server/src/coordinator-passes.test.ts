import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { Deferred, Effect, Fiber, Queue } from 'effect'

import { makeCoordinatorPasses } from './coordinator-passes.ts'

const first = ThreadId.make('coordinator-1')
const second = ThreadId.make('coordinator-2')

const heldPasses = Effect.gen(function* () {
  const release = yield* Deferred.make<void>()
  const steps = yield* Queue.unbounded<string>()

  const passes = makeCoordinatorPasses((id, { sequence, reason }) =>
    Queue.offer(steps, `${id} starts ${sequence} on ${reason}`).pipe(
      Effect.andThen(id === second ? Effect.void : Deferred.await(release)),
      Effect.andThen(Queue.offer(steps, `${id} ends ${sequence}`)),
      Effect.onInterrupt(() => Queue.offer(steps, `${id} stops ${sequence}`)),
      Effect.asVoid,
    ),
  )

  return { passes, release, steps }
})

test('runs another coordinator while one is held, and repeats the held one once with its last request', () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { passes, release, steps } = yield* heldPasses

      yield* passes.request(first, { sequence: 1, reason: 'Wake' })

      expect(yield* Queue.take(steps)).toBe('coordinator-1 starts 1 on Wake')

      yield* passes.request(first, { sequence: 2, reason: 'Tick' })

      yield* passes.request(first, { sequence: 3, reason: 'Wake' })

      yield* passes.request(second, { sequence: 7, reason: 'Wake' })

      expect(yield* Queue.takeN(steps, 2)).toEqual([
        'coordinator-2 starts 7 on Wake',
        'coordinator-2 ends 7',
      ])

      yield* Deferred.succeed(release, undefined)

      expect(yield* Queue.takeN(steps, 3)).toEqual([
        'coordinator-1 ends 1',
        'coordinator-1 starts 3 on Tick',
        'coordinator-1 ends 3',
      ])

      yield* passes.request(first, { sequence: 4, reason: 'Wake' })

      expect(yield* Queue.takeN(steps, 2)).toEqual([
        'coordinator-1 starts 4 on Wake',
        'coordinator-1 ends 4',
      ])
    }),
  ))

test('stops every pass with the fiber that requested it', () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { passes, steps } = yield* heldPasses

      const requester = yield* Effect.forkChild(
        passes.request(first, { sequence: 1, reason: 'Wake' }).pipe(Effect.andThen(Effect.never)),
      )

      expect(yield* Queue.take(steps)).toBe('coordinator-1 starts 1 on Wake')

      yield* Fiber.interrupt(requester)

      expect(yield* Queue.clear(steps)).toEqual(['coordinator-1 stops 1'])
    }),
  ))
