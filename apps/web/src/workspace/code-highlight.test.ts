import { expect, test } from 'bun:test'

import { Deferred, Effect, Fiber } from 'effect'
import { TestClock } from 'effect/testing'

import { silentWorker, tokenizingWorker } from './code-highlight.fixture.ts'
import { makeCodeHighlighter } from './code-highlight.ts'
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

const wait = (seconds: number) =>
  Effect.repeat(TestClock.adjust('5 seconds'), { times: seconds / 5 - 1 })

const ask = (highlight: ReturnType<typeof makeCodeHighlighter>, source: string) =>
  Effect.forkChild(
    Effect.map(highlight(json(source)), (colored) => colored?.map((code) => code.source)),
    { startImmediately: true },
  )

const outages = [
  { outage: 'fails to load', broken: unreachableWorker },
  { outage: 'never finishes loading', broken: () => silentWorker() },
]

test.each(outages)(
  'colors every waiting block by itself after the worker $outage',
  async ({ outage, broken }) => {
    let reachable = false

    const highlight = makeCodeHighlighter(() => (reachable ? tokenizingWorker() : broken()))

    const colored = await run(
      Effect.gen(function* () {
        const first = yield* ask(highlight, `["${outage}", 1]`)

        yield* wait(150)

        const second = yield* ask(highlight, `["${outage}", 2]`)

        yield* wait(15)

        reachable = true

        yield* wait(60)

        return yield* Effect.all([Fiber.join(first), Fiber.join(second)])
      }),
    )

    expect(colored).toEqual([[`["${outage}", 1]`], [`["${outage}", 2]`]])
  },
)

test('starts a worker that never loads every 30 seconds and then stops for the whole page', async () => {
  let starts = 0

  const highlight = makeCodeHighlighter(() => {
    starts += 1

    return unreachableWorker()
  })

  const results = await run(
    Effect.gen(function* () {
      const blocks = yield* Effect.forEach(['[10]', '[11]', '[12]'], (source) =>
        ask(highlight, source),
      )

      const counts: Array<number> = []

      for (const seconds of [25, 5, 30, 240, 3600]) {
        yield* wait(seconds)

        counts.push(starts)
      }

      return { counts, colors: yield* Effect.forEach(blocks, (block) => Fiber.join(block)) }
    }),
  )

  expect(results).toEqual({
    counts: [1, 2, 3, 11, 11],
    colors: [undefined, undefined, undefined],
  })
})

test('replaces a loaded worker that stops replying and colors the next code at once', async () => {
  const posted = Deferred.makeUnsafe<void>()
  let stuck = true

  const stuckWorker = (): ReturnType<typeof silentWorker> => {
    const worker: ReturnType<typeof silentWorker> = silentWorker(() => {
      worker.dispatchEvent(new Event('message'))

      Deferred.doneUnsafe(posted, Effect.void)
    })

    return worker
  }

  const highlight = makeCodeHighlighter(() => (stuck ? stuckWorker() : tokenizingWorker()))

  const results = await run(
    Effect.gen(function* () {
      const [first, second] = yield* Effect.all([ask(highlight, '[2]'), ask(highlight, '[2, 2]')])

      yield* Deferred.await(posted)

      stuck = false

      yield* TestClock.adjust('10 seconds')

      return yield* Effect.all([Fiber.join(first), Fiber.join(second)])
    }),
  )

  expect(results).toEqual([undefined, ['[2, 2]']])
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
