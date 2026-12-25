import { expect, test } from 'bun:test'

import { Deferred, Effect, Fiber, Option, Stream, SubscriptionRef } from 'effect'
import { TestClock } from 'effect/testing'

import { silentWorker, tokenizingWorker } from './code-highlight.fixture.ts'
import { blockColors, makeCodeHighlighter } from './code-highlight.ts'
import { codeRuns } from './code-tokenizer.ts'

const json = (source: string) => ({ language: 'json', sources: [source] })

const run = <A, E>(effect: Effect.Effect<A, E>) =>
  effect.pipe(Effect.provide(TestClock.layer()), Effect.timeout('30 seconds'), Effect.runPromise)

const unreachableWorker = (): ReturnType<typeof silentWorker> => {
  const worker: ReturnType<typeof silentWorker> = silentWorker(() => {
    worker.dispatchEvent(new Event('error'))
  })

  return worker
}

test('leaves code plain when the worker cannot load and colors it after a pause', async () => {
  let reachable = false

  const highlight = makeCodeHighlighter(() => {
    return reachable ? tokenizingWorker() : unreachableWorker()
  })

  const results = await run(
    Effect.gen(function* () {
      const failed = yield* Effect.option(highlight(json('[1]')))

      reachable = true

      const resting = yield* Effect.option(highlight(json('[1]')))

      yield* TestClock.adjust('30 seconds')

      const [colored] = (yield* highlight(json('[1]'))) ?? []

      return { failed, resting, colored: colored?.source }
    }),
  )

  expect(results).toEqual({ failed: Option.none(), resting: Option.none(), colored: '[1]' })
})

test('replaces a worker that stops replying', async () => {
  const posted = Deferred.makeUnsafe<void>()
  let stuck = true

  const highlight = makeCodeHighlighter(() =>
    stuck ? silentWorker(() => Deferred.doneUnsafe(posted, Effect.void)) : tokenizingWorker(),
  )

  const results = await run(
    Effect.gen(function* () {
      const waiting = yield* Effect.forkChild(Effect.option(highlight(json('[2]'))))

      yield* Deferred.await(posted)

      stuck = false

      yield* TestClock.adjust('10 seconds')

      const first = yield* Fiber.join(waiting)
      const [second] = (yield* highlight(json('[2]'))) ?? []

      return { first, second: second?.source }
    }),
  )

  expect(results).toEqual({ first: Option.none(), second: '[2]' })
})

test('drops queued code when its block leaves before the worker is free', async () => {
  const posted = Deferred.makeUnsafe<() => void>()
  const received: Array<string> = []

  const highlight = makeCodeHighlighter(() =>
    tokenizingWorker(({ input, reply }) => {
      received.push(...input.sources)

      if (received.length > 1) {
        reply()
      } else {
        Deferred.doneUnsafe(posted, Effect.succeed(reply))
      }
    }),
  )

  const colored = await run(
    Effect.gen(function* () {
      const first = yield* Effect.forkChild(highlight(json('[3]')))

      const reply = yield* Deferred.await(posted)

      const [left, last] = yield* Effect.all([
        Effect.forkChild(highlight(json('[4]')), { startImmediately: true }),
        Effect.forkChild(highlight(json('[5]')), { startImmediately: true }),
      ])

      yield* Fiber.interrupt(left)

      reply()

      yield* Fiber.join(first)

      return yield* Fiber.join(last)
    }),
  )

  expect(colored?.map(({ source }) => source)).toEqual(['[5]'])
  expect(received).toEqual(['[3]', '[5]'])
})

test('keeps the order of a batch that mixes cached, repeated and new code', async () => {
  const received: Array<ReadonlyArray<string>> = []

  const highlight = makeCodeHighlighter(() =>
    tokenizingWorker(({ input, reply }) => {
      received.push(input.sources)

      reply()
    }),
  )

  const colored = await run(
    Effect.andThen(
      highlight(json('[6]')),
      highlight({ language: 'json', sources: ['{"a": 7}', '[6]', '{"a": 7}', '[8, 8]'] }),
    ),
  )

  expect(received).toEqual([['[6]'], ['{"a": 7}', '[8, 8]']])

  expect(colored?.map(({ source, runs }) => [source, runs])).toEqual(
    ['{"a": 7}', '[6]', '{"a": 7}', '[8, 8]'].map((source) => [source, codeRuns('json', source)]),
  )
})

const firstColors = (
  highlight: ReturnType<typeof makeCodeHighlighter>,
  code: SubscriptionRef.SubscriptionRef<ReturnType<typeof json>>,
) =>
  blockColors(highlight, Symbol('block'), SubscriptionRef.changes(code)).pipe(
    Stream.runHead,
    Effect.map(Option.map((colored) => colored.map(({ source }) => source))),
    Effect.forkChild({ startImmediately: true }),
  )

const minutes = (times: number) => Effect.repeat(TestClock.adjust('1 minute'), { times })

test('colors a block by itself once the worker loads again', async () => {
  let starts = 0

  const highlight = makeCodeHighlighter(() => {
    starts += 1

    return starts > 2 ? tokenizingWorker() : unreachableWorker()
  })

  const colored = await run(
    Effect.gen(function* () {
      const waiting = yield* firstColors(highlight, yield* SubscriptionRef.make(json('[9]')))

      yield* minutes(5)

      return yield* Fiber.join(waiting)
    }),
  )

  expect(colored).toEqual(Option.some(['[9]']))
})

test('stops asking a worker that never loads', async () => {
  let starts = 0

  const highlight = makeCodeHighlighter(() => {
    starts += 1

    return unreachableWorker()
  })

  const counts = await run(
    Effect.gen(function* () {
      const waiting = yield* firstColors(highlight, yield* SubscriptionRef.make(json('[10]')))

      yield* minutes(60)

      const known = starts

      yield* minutes(60)

      yield* Fiber.interrupt(waiting)

      return { early: known, late: starts }
    }),
  )

  expect(counts).toEqual({ early: 6, late: 6 })
})

test('sends changed text at once while a block waits to ask again', async () => {
  const posted = Deferred.makeUnsafe<void>()
  let stuck = true

  const highlight = makeCodeHighlighter(() =>
    stuck ? silentWorker(() => Deferred.doneUnsafe(posted, Effect.void)) : tokenizingWorker(),
  )

  const colored = await run(
    Effect.gen(function* () {
      const code = yield* SubscriptionRef.make(json('[13'))
      const waiting = yield* firstColors(highlight, code)

      yield* Deferred.await(posted)

      stuck = false

      yield* TestClock.adjust('10 seconds')

      yield* SubscriptionRef.set(code, json('[13]'))

      return yield* Fiber.join(waiting)
    }),
  )

  expect(colored).toEqual(Option.some(['[13]']))
})
