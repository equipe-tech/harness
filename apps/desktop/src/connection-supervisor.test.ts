import { expect, test } from 'bun:test'

import { Clock, Deferred, Effect, Exit } from 'effect'
import type { Scope } from 'effect'
import { TestClock } from 'effect/testing'

import { superviseConnection, wakeSignal } from './connection-supervisor.ts'

type Attempt = Parameters<typeof superviseConnection<{ reason: string }, never>>[0]

const lost = { reason: 'Connection' }

const refused: Attempt = () => Effect.fail(lost)

const refusedAfter =
  (delay: '200 millis' | '5 seconds'): Attempt =>
  () =>
    Effect.andThen(Effect.sleep(delay), Effect.fail(lost))

const heldFor =
  (delay: '1 second' | '61 seconds'): Attempt =>
  (established) =>
    Effect.raceFirst(
      established(Effect.void),
      Effect.andThen(Effect.sleep(delay), Effect.fail(lost)),
    )

const supervised = Effect.fnUntraced(function* (attemptAt: (dial: number) => Attempt) {
  const { wakes, wake } = yield* wakeSignal
  const dials: Array<number> = []
  let exhausted = 0

  const fiber = yield* superviseConnection<{ reason: string }, never>(
    (established) =>
      Effect.gen(function* () {
        const attempt = attemptAt(dials.length)

        dials.push(yield* Clock.currentTimeMillis)

        return yield* attempt(established)
      }),
    {
      wakes,
      retrying: () => Effect.void,
      exhausted: () =>
        Effect.sync(() => {
          exhausted += 1
        }),
      resuming: Effect.void,
    },
  ).pipe(Effect.forkScoped({ startImmediately: true }))

  const send = (signal: 'Focused' | 'Returned', times = 1) =>
    Effect.gen(function* () {
      for (let index = 0; index < times; index += 1) {
        wake(signal)
      }

      yield* TestClock.adjust(0)
    })

  return { dials, wake: send, fiber, exhausted: () => exhausted }
})

const ladder = [0, 400, 1200, 2800, 6000, 12_400, 25_200, 40_200]

const run = <E>(scenario: Effect.Effect<void, E, Scope.Scope>) =>
  scenario.pipe(Effect.scoped, Effect.provide(TestClock.layer()), Effect.runPromise)

test('six independent losses after a stable minute each recover at the first delay', () =>
  Effect.gen(function* () {
    const { dials, exhausted } = yield* supervised(() => heldFor('61 seconds'))

    yield* TestClock.adjust('369 seconds')

    expect(dials).toEqual([0, 61_400, 122_800, 184_200, 245_600, 307_000, 368_400])
    expect(exhausted()).toBe(0)
  }).pipe(run))

test('a link that keeps dropping after its proof backs off to the cap without giving up', () =>
  Effect.gen(function* () {
    const { dials, exhausted } = yield* supervised(() => heldFor('1 second'))

    yield* TestClock.adjust('96 seconds')

    expect(dials).toEqual([
      0, 1400, 3200, 5800, 10_000, 17_400, 31_200, 47_200, 63_200, 79_200, 95_200,
    ])

    expect(exhausted()).toBe(0)
  }).pipe(run))

test('consecutive failed negotiations stop until a return restores the whole budget', () =>
  Effect.gen(function* () {
    const { dials, wake, exhausted } = yield* supervised(() => refused)

    yield* TestClock.adjust('1 hour')

    expect(dials).toEqual(ladder)
    expect(exhausted()).toBe(1)

    yield* wake('Returned', 5)

    yield* TestClock.adjust('1 hour')

    expect(dials).toEqual([...ladder, ...ladder.map((at) => at + 3_600_000)])
    expect(exhausted()).toBe(2)
  }).pipe(run))

test('a focus grants a stopped connection one attempt, and none while one is already due', () =>
  Effect.gen(function* () {
    const { dials, wake } = yield* supervised(() => refused)

    yield* TestClock.adjust('10 seconds')

    yield* wake('Focused', 5)

    yield* TestClock.adjust('1 hour')

    expect(dials).toEqual(ladder)

    yield* wake('Focused', 5)

    yield* wake('Focused', 5)

    expect(dials).toEqual([...ladder, 3_610_000])

    yield* TestClock.adjust('1 hour')

    expect(dials).toEqual([...ladder, 3_610_000, 3_625_000])
  }).pipe(run))

test('a burst of returns cuts one backoff short and never opens a second connection', () =>
  Effect.gen(function* () {
    const { dials, wake } = yield* supervised((dial) =>
      dial < 4 ? refused : heldFor('61 seconds'),
    )

    yield* TestClock.adjust('3 seconds')

    yield* wake('Returned', 5)

    yield* wake('Returned', 5)

    yield* TestClock.adjust('10 seconds')

    expect(dials).toEqual([0, 400, 1200, 2800, 3000])
  }).pipe(run))

test('constant wakes on unreachable nodes add one budget a minute and cannot outrun the delays', () =>
  Effect.gen(function* () {
    const targets = [
      yield* supervised(() => refused),
      yield* supervised(() => refusedAfter('200 millis')),
      yield* supervised(() => refusedAfter('5 seconds')),
    ]

    for (let elapsed = 0; elapsed < 60_000; elapsed += 100) {
      yield* TestClock.adjust('100 millis')

      for (const { wake } of targets) {
        yield* wake('Focused')

        yield* wake('Returned')

        yield* wake('Focused')
      }
    }

    expect(targets.map(({ dials }) => dials)).toEqual([
      [0, 100, 500, 1300, 2900, 6100, 12_500, 25_300, 40_300, 55_300],
      [0, 200, 800, 1800, 3600, 7000, 13_600, 26_600, 41_800, 57_000],
      [0, 5000, 10_400, 16_200, 22_800, 31_000, 42_400],
    ])
  }).pipe(run))

test('a return that arrives while the last attempt fails is answered by another attempt', () =>
  Effect.gen(function* () {
    const { dials, wake, exhausted } = yield* supervised(() => refusedAfter('5 seconds'))

    yield* TestClock.adjust('76 seconds')

    yield* wake('Returned')

    yield* wake('Focused')

    yield* TestClock.adjust('5 seconds')

    expect(exhausted()).toBe(1)
    expect(dials.slice(7)).toEqual([75_200, 80_200])
  }).pipe(run))

test('a focus during the last attempt grants nothing, and one after it still does', () =>
  Effect.gen(function* () {
    const { dials, wake, exhausted } = yield* supervised(() => refusedAfter('5 seconds'))

    yield* TestClock.adjust('76 seconds')

    yield* wake('Focused')

    yield* TestClock.adjust('1 hour')

    expect(exhausted()).toBe(1)
    expect(dials.slice(7)).toEqual([75_200])

    yield* wake('Focused')

    expect(dials.slice(7)).toEqual([75_200, 3_676_000])
  }).pipe(run))

test('a return keeps a connection that answers and replaces a silent one at once', () =>
  Effect.gen(function* () {
    const answer = yield* Deferred.make<void>()
    const silence = yield* Deferred.make<void, { reason: string }>()

    const checks = [Deferred.await(answer), Effect.void, Deferred.await(silence)]

    let checked = 0

    const verify = Effect.suspend(() => checks[checked++] ?? Effect.void)

    const { dials, wake } = yield* supervised(() => (established) => established(verify))

    yield* wake('Returned', 5)

    yield* wake('Returned', 5)

    expect(checked).toBe(1)

    yield* Deferred.succeed(answer, undefined)

    yield* TestClock.adjust('1 second')

    expect(checked).toBe(2)
    expect(dials).toEqual([0])

    yield* wake('Returned')

    yield* Deferred.fail(silence, { reason: 'Unavailable' })

    yield* TestClock.adjust(0)

    expect(dials).toEqual([0, 1000])
  }).pipe(run))

test('a refusal of trust ends supervision even with a return waiting', () =>
  Effect.gen(function* () {
    const refusal = yield* Deferred.make<never, { reason: string }>()

    const { dials, wake, fiber } = yield* supervised(() => () => Deferred.await(refusal))

    yield* wake('Returned', 5)

    yield* Deferred.fail(refusal, { reason: 'HostKey' })

    yield* TestClock.adjust('1 hour')

    expect(fiber.pollUnsafe()).toEqual(Exit.fail({ reason: 'HostKey' }))
    expect(dials).toEqual([0])
  }).pipe(run))
