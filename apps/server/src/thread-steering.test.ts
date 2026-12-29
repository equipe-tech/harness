import { expect, test } from 'bun:test'

import { BunServices } from '@effect/platform-bun'
import { activeRun } from '@harness/agent-loop/thread-projections'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, RunId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import { makeThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import type { ThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Context, Deferred, Effect, Fiber, Layer, Option, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import {
  answer,
  assistantText,
  hold,
  responseEnded,
  scriptedProvider,
  toolCall,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { createThread, pollUntil, run, threadProject } from './scenario.test-utils.ts'
import { savedEvents } from './thread-attempt.ts'
import { ThreadExecution, threadExecutionLayer } from './thread-execution.ts'

const fixture = (
  provider: ReturnType<typeof scriptedProvider>,
  afterRun: Effect.Effect<void> = Effect.void,
) =>
  Effect.gen(function* () {
    const { database, cwd, id } = yield* threadProject
    const authority = yield* makeThreadAuthority

    const held: ThreadAuthority = {
      ...authority,
      withOwnership: (thread, use) =>
        authority.withOwnership(thread, (owner) =>
          use({
            trackRun: (tracked) =>
              Effect.tap(owner.trackRun(tracked), () => (thread === id ? afterRun : Effect.void)),
          }),
        ),
    }

    const services = yield* Layer.build(
      threadExecutionLayer(database, held, () => provider.layer).pipe(
        Layer.provide(BunServices.layer),
      ),
    )

    const execution = Context.get(services, ThreadExecution)

    const send = (key: string, thread: ThreadId = id) =>
      execution.submit({ id: thread, inputId: InputId.make(key), text: key })

    const ended = (runs: number) =>
      pollUntil(
        savedEvents(database, id),
        (events) =>
          Option.isNone(activeRun(events)) &&
          events.filter(({ _tag }) => _tag === 'RunEnded' || _tag === 'RunCancelled').length ===
            runs,
      )

    return { id, cwd, database, execution, send, ended }
  })

const settling = () => {
  const closing = Deferred.makeUnsafe<void>()
  const release = Deferred.makeUnsafe<void>()

  return {
    closing: Deferred.await(closing),
    release: Deferred.succeed(release, undefined),
    afterRun: Effect.andThen(Deferred.succeed(closing, undefined), Deferred.await(release)),
  }
}

const retriesWaiting = (count: number) =>
  TestClock.testClockWith((clock) =>
    TestClock.withLive(
      pollUntil(
        Effect.sync(() => clock.stateUnsafe().sleeps.length),
        (sleeps) => sleeps === count,
      ),
    ),
  )

const advancedUntilDone = <A, E>(fiber: Fiber.Fiber<A, E>) =>
  Effect.raceFirst(
    Fiber.join(fiber),
    Effect.forever(
      Effect.andThen(TestClock.adjust('25 millis'), TestClock.withLive(Effect.sleep('5 millis'))),
    ),
  )

const prompts = (provider: ReturnType<typeof scriptedProvider>, index: number) =>
  provider
    .requestAt(index)
    .messages.flatMap((message) => (message._tag === 'UserMessage' ? [message.text] : []))

test('a message sent while the model answers joins that run and keeps its finished text', async () => {
  const streaming = Deferred.makeUnsafe<void>()

  const provider = scriptedProvider([
    () => Stream.concat(Stream.make(assistantText('Reading.')), hold(streaming)),
    answer('Skipped paid invoices.'),
  ])

  const events = await run(
    Effect.gen(function* () {
      const { send, ended } = yield* fixture(provider)

      yield* send('Fix the rounding.')

      yield* Deferred.await(streaming)

      expect(yield* send('Skip paid invoices.')).toBe(InputId.make('Skip paid invoices.'))

      return yield* ended(1)
    }),
  )

  expect(prompts(provider, 1)).toEqual(['Fix the rounding.', 'Skip paid invoices.'])
  expect(provider.requestAt(1).runId).toBe(provider.requestAt(0).runId)

  expect(
    events.flatMap((event) =>
      event._tag === 'ItemCompleted' && event.item._tag === 'AssistantText'
        ? [event.item.text]
        : [],
    ),
  ).toEqual(['Reading.', 'Skipped paid invoices.'])
})

test.each(['ends', 'is stopped'])(
  'a message sent just after a run %s starts the next run',
  async (cause) => {
    const streaming = Deferred.makeUnsafe<void>()
    const { closing, release, afterRun } = settling()

    const provider = scriptedProvider([
      cause === 'ends' ? answer('Fixed.') : () => hold(streaming),
      answer('Tested.'),
    ])

    const events = await run(
      Effect.gen(function* () {
        const { id, database, execution, send, ended } = yield* fixture(provider, afterRun)

        yield* send('Fix the rounding.')

        if (cause === 'is stopped') {
          yield* Deferred.await(streaming)

          const runId = Option.getOrThrow(activeRun(yield* savedEvents(database, id)))

          yield* execution.cancel(id, runId)
        }

        yield* closing

        yield* Effect.gen(function* () {
          const sent = yield* Effect.forkChild(send('Add a test.'))

          yield* retriesWaiting(1)

          expect(sent.pollUnsafe()).toBeUndefined()

          expect(
            (yield* savedEvents(database, id)).filter(({ _tag }) => _tag === 'InputQueued'),
          ).toHaveLength(1)

          yield* release

          yield* TestClock.withLive(pollUntil(execution.activeRuns, (active) => active === 0))

          expect(yield* advancedUntilDone(sent)).toBe(InputId.make('Add a test.'))
        }).pipe(Effect.provide(TestClock.layer()))

        return yield* ended(2)
      }),
    )

    expect(events.filter(({ _tag }) => _tag === 'InputQueued')).toHaveLength(2)
    expect(prompts(provider, 1).at(-1)).toBe('Add a test.')
    expect(provider.requestAt(1).runId).not.toBe(provider.requestAt(0).runId)
  },
)

test('sends that wait for one thread to settle do not hold back another thread', async () => {
  const { closing, afterRun } = settling()
  const reviewing = Deferred.makeUnsafe<void>()
  const provider = scriptedProvider([answer('Fixed.'), () => hold(reviewing)])

  await run(
    Effect.gen(function* () {
      const { cwd, database, send } = yield* fixture(provider, afterRun)
      const other = yield* createThread(database, cwd)

      yield* send('Fix the rounding.')

      yield* closing

      const waiting = yield* Effect.gen(function* () {
        const sends = yield* Effect.forEach(Array.from({ length: 64 }), (_, index) =>
          Effect.forkScoped(send(`Wait ${index}`)),
        )

        yield* retriesWaiting(64)

        return sends
      }).pipe(Effect.provide(TestClock.layer()))

      expect(yield* send('Review the API.', other)).toBe(InputId.make('Review the API.'))

      yield* Deferred.await(reviewing)

      yield* Fiber.interruptAll(waiting)
    }),
  )

  expect(prompts(provider, 1)).toEqual(['Review the API.'])
})

const asks = () =>
  scriptedProvider([
    () =>
      Stream.make(
        toolCall('ask', 'question', { questions: [{ question: 'Which folder?' }] }),
        responseEnded('ToolUse'),
      ),
  ])

const expectUnanswered = (database: string, id: ThreadId) =>
  Effect.map(savedEvents(database, id), (events) => {
    const tags = events.map(({ _tag }) => _tag)

    expect(tags).toContain('QuestionAsked')
    expect(tags).not.toContain('QuestionAnswered')
  })

test('a message for a run that stops to ask a question does not answer that question', async () => {
  const { closing, release, afterRun } = settling()

  await run(
    Effect.gen(function* () {
      const { id, database, execution, send } = yield* fixture(asks(), afterRun)

      yield* send('Fix the rounding.')

      yield* closing

      yield* Effect.gen(function* () {
        const sent = yield* Effect.forkChild(Effect.flip(send('Skip paid invoices.')))

        yield* retriesWaiting(1)

        yield* release

        yield* TestClock.withLive(pollUntil(execution.activeRuns, (active) => active === 0))

        expect(yield* advancedUntilDone(sent)).toMatchObject({ reason: 'Busy' })
      }).pipe(Effect.provide(TestClock.layer()))

      yield* expectUnanswered(database, id)
    }),
  )
})

test('a message written during a run does not answer a question that the run already parked on', () =>
  run(
    Effect.gen(function* () {
      const { id, database, execution, send } = yield* fixture(asks())

      yield* send('Fix the rounding.')

      yield* pollUntil(savedEvents(database, id), (events) =>
        events.some(({ _tag }) => _tag === 'QuestionAsked'),
      )

      yield* pollUntil(execution.activeRuns, (active) => active === 0)

      const refused = yield* Effect.flip(
        execution.submit({
          id,
          inputId: InputId.make('steering'),
          text: 'Skip paid invoices.',
          steers: true,
        }),
      )

      expect(refused).toMatchObject({ reason: 'Busy' })

      yield* expectUnanswered(database, id)
    }),
  ))

const queued = (inputId: string) => ({
  _tag: 'InputQueued' as const,
  inputId: InputId.make(inputId),
  text: inputId,
  delivery: 'Interrupt' as const,
  attachments: [],
  mentions: [],
})

test('Continue delivers a message that a stopped run never read', async () => {
  const provider = scriptedProvider([answer('Skipped paid invoices.')])
  const runId = RunId.make('stopped')

  await run(
    Effect.gen(function* () {
      const { id, database, execution, ended } = yield* fixture(provider)

      yield* ThreadStore.use((store) =>
        store.appendBatch(id, [
          queued('Fix the rounding.'),
          { _tag: 'InputAccepted', inputId: InputId.make('Fix the rounding.'), runId },
          queued('Skip paid invoices.'),
          { _tag: 'RunCancelled', runId },
        ]),
      ).pipe(Effect.provide(ThreadStore.sqlite(database)))

      yield* execution.submit({
        id,
        inputId: InputId.make('continue'),
        text: '',
        continuation: true,
      })

      yield* ended(2)
    }),
  )

  expect(prompts(provider, 0)).toContain('Skip paid invoices.')
})
