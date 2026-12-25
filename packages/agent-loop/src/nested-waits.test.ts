import { expect, test } from 'bun:test'

import { RunId, ToolCallId } from '@harness/contracts/ids'
import { Deferred, Effect, Fiber, Layer, Queue } from 'effect'
import { TestClock } from 'effect/testing'

import { signal, thread } from './agent-loop.fixture.ts'
import { CodeModeCells } from './code-mode-cells.ts'
import { KeepCellObserved } from './nested-waits.ts'
import { ThreadStore } from './thread-store.ts'

const owner = { threadId: thread, runId: RunId.make('cell-run') }

type Observation = Partial<Parameters<CodeModeCells['Service']['observe']>[2]>

const commandWait = (milliseconds: number, work: Effect.Effect<void>) =>
  Effect.flatMap(KeepCellObserved, (keepObserved) =>
    keepObserved(milliseconds, Effect.raceFirst(work, Effect.sleep(milliseconds))),
  )

const withScript = <A, E>(
  source: string,
  scenario: (cell: {
    readonly started: Effect.Effect<string>
    readonly exit: Deferred.Deferred<void>
    readonly observe: (
      options?: Observation,
    ) => Effect.Effect<
      Fiber.Fiber<
        Effect.Success<ReturnType<CodeModeCells['Service']['observe']>>,
        Effect.Error<ReturnType<CodeModeCells['Service']['observe']>>
      >
    >
  }) => Effect.Effect<A, E>,
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const cells = yield* CodeModeCells
      const scope = yield* Effect.scope
      const calls = yield* Queue.unbounded<string>()
      const exit = yield* Deferred.make<void>()

      const cellId = yield* cells.start({
        ...owner,
        source,
        toolCallId: ToolCallId.make('exec'),
        tools: ['command', 'hold'].map((name) => ({ name, help: '' })),
        invoke: (_cellId, { name }) =>
          Queue.offer(calls, name).pipe(
            Effect.andThen(
              name === 'command' ? commandWait(30_000, Deferred.await(exit)) : Effect.never,
            ),
            Effect.as({ _tag: 'Completed', content: null } as const),
          ),
      })

      return yield* scenario({
        started: Queue.take(calls),
        exit,
        observe: (options) =>
          Effect.forkIn(
            cells.observe(owner, cellId, { yieldRequested: Effect.never, ...options }),
            scope,
            { startImmediately: true },
          ),
      })
    }).pipe(
      Effect.provide(TestClock.layer()),
      Effect.scoped,
      Effect.provide(CodeModeCells.layer.pipe(Layer.provide(ThreadStore.sqlite(':memory:')))),
      Effect.timeout('30 seconds'),
    ),
  )

test('returns a finished script in one observation when its command outlasts the default yield', async () => {
  const observation = await withScript(
    'await tools.command({}); text("built")',
    ({ started, exit, observe }) =>
      Effect.gen(function* () {
        const observing = yield* observe()

        yield* started

        yield* TestClock.adjust('25 seconds')

        yield* signal(exit)

        return yield* Fiber.join(observing)
      }),
  )

  expect(observation).toMatchObject({ state: { _tag: 'Completed' }, output: 'built' })
})

test('yields one second after a command ends early while the script goes on', async () => {
  const { early, observation } = await withScript(
    'text("printed"); await tools.command({}); await tools.hold({})',
    ({ started, exit, observe }) =>
      Effect.gen(function* () {
        const observing = yield* observe()

        yield* started

        yield* TestClock.adjust('12 seconds')

        yield* signal(exit)

        yield* started

        yield* TestClock.adjust('999 millis')

        const early = observing.pollUnsafe()

        yield* TestClock.adjust('1 millis')

        return { early, observation: yield* Fiber.join(observing) }
      }),
  )

  expect(early).toBeUndefined()
  expect(observation).toMatchObject({ state: { _tag: 'Yielded' }, output: 'printed' })
})

test('yields after four minutes when a silent script keeps waiting for commands', async () => {
  const { early, observation } = await withScript(
    'for (;;) await tools.command({})',
    ({ started, observe }) =>
      Effect.gen(function* () {
        const observing = yield* observe()

        for (let elapsed = 0; elapsed < 7; elapsed++) {
          yield* started

          yield* TestClock.adjust('30 seconds')
        }

        yield* started

        yield* TestClock.adjust('29 seconds')

        const early = observing.pollUnsafe()

        yield* TestClock.adjust('1 second')

        return { early, observation: yield* Fiber.join(observing) }
      }),
  )

  expect(early).toBeUndefined()
  expect(observation).toMatchObject({ state: { _tag: 'Yielded' }, output: '' })
})

test.each([
  ['text', 'text("first")'],
  ['an image', 'image("data:image/png;base64,iVBORw0KGgo=")'],
])('delivers %s within thirty seconds and then lets the next wait outlast it', async (_, print) => {
  const { early, delivered, next } = await withScript(
    `await tools.command({}); ${print}; for (;;) await tools.command({})`,
    ({ started, observe }) =>
      Effect.gen(function* () {
        const observing = yield* observe()

        yield* started

        yield* TestClock.adjust('30 seconds')

        yield* started

        yield* TestClock.adjust('29999 millis')

        const early = observing.pollUnsafe()

        yield* TestClock.adjust('1 millis')

        const delivered = yield* Fiber.join(observing)
        const waiting = yield* observe()

        for (let elapsed = 0; elapsed < 2; elapsed++) {
          yield* started

          yield* TestClock.adjust('30 seconds')
        }

        yield* started

        return { early, delivered, next: waiting.pollUnsafe() }
      }),
  )

  expect(early).toBeUndefined()
  expect(delivered.state).toEqual({ _tag: 'Yielded' })
  expect(delivered.output + (delivered.imageNotices ?? '')).toMatch(/^first$|^\[Image not sent/)
  expect(next).toBeUndefined()
})

test('keeps an explicit yield time while a command is still waiting', async () => {
  const observation = await withScript('await tools.command({})', ({ started, observe }) =>
    Effect.gen(function* () {
      const observing = yield* observe({ yieldTimeMs: 10_000 })

      yield* started

      yield* TestClock.adjust('10 seconds')

      return yield* Fiber.join(observing)
    }),
  )

  expect(observation.state).toEqual({ _tag: 'Yielded' })
})

test('stops an extended wait on input without advancing the clock', async () => {
  const observation = await withScript(
    'text("printed"); await tools.command({})',
    ({ started, observe }) =>
      Effect.gen(function* () {
        const input = yield* Deferred.make<void>()

        const observing = yield* observe({ yieldRequested: Deferred.await(input) })

        yield* started

        yield* TestClock.adjust('15 seconds')

        yield* signal(input)

        return yield* Fiber.join(observing)
      }),
  )

  expect(observation).toMatchObject({ state: { _tag: 'Yielded' }, output: 'printed' })
})

test('delivers an explicit yield during an extended wait without advancing the clock', async () => {
  const observation = await withScript(
    `const second = tools.command({});
    await tools.command({}).then(() => { text("printed"); yield_control(); });
    await second;
    await tools.hold({})`,
    ({ started, exit, observe }) =>
      Effect.gen(function* () {
        const observing = yield* observe()

        yield* started

        yield* started

        yield* TestClock.adjust('15 seconds')

        yield* signal(exit)

        return yield* Fiber.join(observing)
      }),
  )

  expect(observation).toMatchObject({ state: { _tag: 'Yielded' }, output: 'printed' })
})
