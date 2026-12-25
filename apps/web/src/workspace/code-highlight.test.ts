import { expect, test } from 'bun:test'

import { Deferred, Effect, Fiber, Option, Queue } from 'effect'
import { TestClock } from 'effect/testing'

import type { HighlightInput } from './code-colors.ts'
import { silentWorker, tokenizingWorker } from './code-highlight.fixture.ts'
import { CodeHighlighter, makeCodeHighlighter } from './code-highlight.ts'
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

const once = (posted: Deferred.Deferred<void>) => () => Deferred.doneUnsafe(posted, Effect.void)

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
  let reachable = false

  const highlight = makeCodeHighlighter(() => {
    starts += 1

    return reachable ? tokenizingWorker() : unreachableWorker()
  })

  const results = await run(
    Effect.gen(function* () {
      const blocks = yield* Effect.forEach(['[10]', '[11]', '[12]'], (source) =>
        ask(highlight, source),
      )

      const counts: Array<number> = []

      for (const seconds of [25, 5, 30, 240, 5]) {
        yield* wait(seconds)

        counts.push(starts)
      }

      const colors = yield* Effect.forEach(blocks, (block) => Fiber.join(block))

      reachable = true

      const resting = yield* Fiber.join(yield* ask(highlight, '[13]'))

      yield* wait(30)

      const later = yield* Fiber.join(yield* ask(highlight, '[13]'))

      return { counts, colors, resting, later }
    }),
  )

  expect(results).toEqual({
    counts: [1, 2, 3, 11, 11],
    colors: [undefined, undefined, undefined],
    resting: undefined,
    later: ['[13]'],
  })
})

test('replaces a worker that is silent for ten seconds', async () => {
  const posted = Deferred.makeUnsafe<void>()
  let stopped = 0

  const highlight = makeCodeHighlighter(() =>
    Object.assign(silentWorker(once(posted)), {
      terminate: () => {
        stopped += 1
      },
    }),
  )

  const counts = await run(
    Effect.gen(function* () {
      yield* ask(highlight, '[14]')

      yield* Deferred.await(posted)

      yield* TestClock.adjust('9 seconds')

      const early = stopped

      yield* TestClock.adjust('1 second')

      return [early, stopped]
    }),
  )

  expect(counts).toEqual([0, 1])
})

test('sends the newest text when it tries again', async () => {
  const received: Array<string> = []
  let source = '[15]'

  const highlight = makeCodeHighlighter(() =>
    source === '[15]'
      ? unreachableWorker()
      : tokenizingWorker(({ input, reply }) => {
          received.push(...input.sources)

          reply()
        }),
  )

  const colored = await run(
    Effect.gen(function* () {
      const block = yield* Effect.forkChild(
        highlight(json(source), {
          owner: Symbol('block'),
          newest: Effect.sync(() => Option.some(json(source))),
        }),
        { startImmediately: true },
      )

      yield* wait(15)

      source = '[16]'

      yield* wait(15)

      return yield* Fiber.join(block)
    }),
  )

  expect(colored?.map((code) => code.source)).toEqual(['[16]'])
  expect(received).toEqual(['[16]'])
})

test.each([0, 15])(
  'lets the next block ask at once when a block leaves %d seconds after a failed start',
  async (seconds) => {
    let reachable = false

    const highlight = makeCodeHighlighter(() =>
      reachable ? tokenizingWorker() : unreachableWorker(),
    )

    const colored = await run(
      Effect.gen(function* () {
        const left = yield* ask(highlight, `[17, ${seconds}]`)

        if (seconds > 0) {
          yield* wait(seconds)
        }

        const next = yield* ask(highlight, `[18, ${seconds}]`)

        reachable = true

        yield* Fiber.interrupt(left)

        return yield* Fiber.join(next)
      }),
    )

    expect(colored).toEqual([`[18, ${seconds}]`])
  },
)

const refusals = [
  {
    failure: 'refuses',
    refuse: ([port]: [MessagePort]) => port.postMessage(null),
    steps: ['worker 1 gets {"refuses": 1}', 'worker 1 gets ["refuses"]'],
  },
  {
    failure: 'never answers',
    refuse: () => undefined,
    steps: [
      'worker 1 gets {"never answers": 1}',
      'worker 1 stops',
      'worker 2 gets ["never answers"]',
    ],
  },
]

test.each(refusals)(
  'colors the next code at once after a loaded worker $failure',
  async ({ failure, refuse, steps }) => {
    const posted = Deferred.makeUnsafe<void>()
    const seen: Array<string> = []
    let starts = 0

    const highlight = makeCodeHighlighter(() => {
      const healthy = tokenizingWorker()
      const name = `worker ${(starts += 1)}`

      const worker = Object.assign(new EventTarget(), {
        postMessage: (input: HighlightInput, ports: [MessagePort]) => {
          worker.dispatchEvent(new Event('message'))

          seen.push(`${name} gets ${input.sources.join()}`)

          if (input.sources.some((source) => source.startsWith('{'))) {
            refuse(ports)

            Deferred.doneUnsafe(posted, Effect.void)
          } else {
            healthy.postMessage(input, ports)
          }
        },
        terminate: () => {
          seen.push(`${name} stops`)
        },
      })

      return worker
    })

    const colored = await run(
      Effect.gen(function* () {
        const bad = yield* ask(highlight, `{"${failure}": 1}`)
        const next = yield* ask(highlight, `["${failure}"]`)

        yield* Deferred.await(posted)

        yield* TestClock.adjust('10 seconds')

        return yield* Effect.all([Fiber.join(bad), Fiber.join(next)])
      }),
    )

    expect(colored).toEqual([undefined, [`["${failure}"]`]])
    expect(seen).toEqual(steps)
  },
)

test('requests the worker script under a new address when it tries again', async () => {
  const failures = Effect.runSync(Queue.unbounded<string>())
  let starts = 0

  const observe = (worker: Worker) => {
    starts += 1

    worker.addEventListener('error', ({ message }) => Queue.offerUnsafe(failures, message))
  }

  process.on('worker', observe)

  const [first, second] = await run(
    Effect.gen(function* () {
      const block = yield* ask(CodeHighlighter.defaultValue(), '[19]')

      const before = yield* Queue.take(failures)

      yield* Effect.repeat(TestClock.adjust('5 seconds'), { until: () => starts === 2 })

      const after = yield* Queue.take(failures)

      yield* Fiber.interrupt(block)

      return [before, after]
    }),
  ).finally(() => process.off('worker', observe))

  expect(first).toContain('/highlight-worker.js?start=1"')
  expect(second).toContain('/highlight-worker.js?start=2"')
})

test('keeps one request at a time and drops queued code when blocks leave', async () => {
  const sentEarly: Array<string> = []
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

      yield* Fiber.interruptAll([left, first])

      yield* Effect.repeat(TestClock.adjust('1 second'), { times: 7 })

      sentEarly.push(...received)

      reply()

      return yield* Fiber.join(last)
    }),
  )

  expect(colored?.map(({ source }) => source)).toEqual(['[5]'])
  expect(sentEarly).toEqual(['[3]'])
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
