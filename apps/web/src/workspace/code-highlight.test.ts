import { expect, test } from 'bun:test'

import { Deferred, Effect, Fiber } from 'effect'
import { TestClock } from 'effect/testing'

import { silentWorker, tokenizingWorker } from './code-highlight.fixture.ts'
import { makeCodeHighlighter } from './code-highlight.ts'
import { codeRuns } from './code-tokenizer.ts'

const json = (source: string) => ({ language: 'json', sources: [source] })

const run = <A, E>(effect: Effect.Effect<A, E>) =>
  effect.pipe(Effect.provide(TestClock.layer()), Effect.timeout('30 seconds'), Effect.runPromise)

test('leaves code plain when the worker cannot load and colors it after a pause', async () => {
  let reachable = false

  const highlight = makeCodeHighlighter(() => {
    if (reachable) {
      return tokenizingWorker()
    }

    const worker = silentWorker()

    queueMicrotask(() => worker.dispatchEvent(new Event('error')))

    return worker
  })

  const results = await run(
    Effect.gen(function* () {
      const failed = yield* highlight(json('[1]'))

      reachable = true

      const resting = yield* highlight(json('[1]'))

      yield* TestClock.adjust('30 seconds')

      const [colored] = (yield* highlight(json('[1]'))) ?? []

      return { failed, resting, colored: colored?.source }
    }),
  )

  expect(results).toEqual({ failed: undefined, resting: undefined, colored: '[1]' })
})

test('replaces a worker that stops replying', async () => {
  const posted = Deferred.makeUnsafe<void>()
  let stuck = true

  const highlight = makeCodeHighlighter(() =>
    stuck ? silentWorker(() => Deferred.doneUnsafe(posted, Effect.void)) : tokenizingWorker(),
  )

  const results = await run(
    Effect.gen(function* () {
      const waiting = yield* Effect.forkChild(highlight(json('[2]')))

      yield* Deferred.await(posted)

      stuck = false

      yield* TestClock.adjust('10 seconds')

      const first = yield* Fiber.join(waiting)
      const [second] = (yield* highlight(json('[2]'))) ?? []

      return { first, second: second?.source }
    }),
  )

  expect(results).toEqual({ first: undefined, second: '[2]' })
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
