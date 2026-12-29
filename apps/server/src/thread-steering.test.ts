import { expect, test } from 'bun:test'

import { BunServices } from '@effect/platform-bun'
import { activeRun } from '@harness/agent-loop/thread-projections'
import { InputId } from '@harness/contracts/ids'
import { makeThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import type { ThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Context, Deferred, Effect, Fiber, Layer, Option, Stream } from 'effect'

import {
  answer,
  assistantText,
  hold,
  scriptedProvider,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { pollUntil, run, threadProject } from './scenario.test-utils.ts'
import { savedEvents } from './thread-attempt.ts'
import { ThreadExecution, threadExecutionLayer } from './thread-execution.ts'

const fixture = (
  provider: ReturnType<typeof scriptedProvider>,
  afterRun: Effect.Effect<void> = Effect.void,
) =>
  Effect.gen(function* () {
    const { database, id } = yield* threadProject
    const authority = yield* makeThreadAuthority

    const held: ThreadAuthority = {
      ...authority,
      withOwnership: (thread, use) =>
        authority.withOwnership(thread, (owner) =>
          use({ trackRun: (tracked) => Effect.tap(owner.trackRun(tracked), () => afterRun) }),
        ),
    }

    const services = yield* Layer.build(
      threadExecutionLayer(database, held, () => provider.layer).pipe(
        Layer.provide(BunServices.layer),
      ),
    )

    const execution = Context.get(services, ThreadExecution)

    const send = (key: string) => execution.submit({ id, inputId: InputId.make(key), text: key })

    const ended = (runs: number) =>
      pollUntil(
        savedEvents(database, id),
        (events) =>
          Option.isNone(activeRun(events)) &&
          events.filter(({ _tag }) => _tag === 'RunEnded' || _tag === 'RunCancelled').length ===
            runs,
      )

    return { id, database, execution, send, ended }
  })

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
    const closing = Deferred.makeUnsafe<void>()
    const release = Deferred.makeUnsafe<void>()

    const provider = scriptedProvider([
      cause === 'ends' ? answer('Fixed.') : () => hold(streaming),
      answer('Tested.'),
    ])

    await run(
      Effect.gen(function* () {
        const { id, database, execution, send, ended } = yield* fixture(
          provider,
          Effect.andThen(Deferred.succeed(closing, undefined), Deferred.await(release)),
        )

        yield* send('Fix the rounding.')

        if (cause === 'is stopped') {
          yield* Deferred.await(streaming)

          const runId = Option.getOrThrow(activeRun(yield* savedEvents(database, id)))

          yield* execution.cancel(id, runId)
        }

        yield* Deferred.await(closing)

        const sent = yield* Effect.forkChild(send('Add a test.'), { startImmediately: true })

        yield* Effect.sleep('60 millis')

        expect((yield* savedEvents(database, id)).at(-1)?._tag).not.toBe('InputQueued')

        yield* Deferred.succeed(release, undefined)

        expect(yield* Fiber.join(sent)).toBe(InputId.make('Add a test.'))

        yield* ended(2)
      }),
    )

    expect(prompts(provider, 1).at(-1)).toBe('Add a test.')
    expect(provider.requestAt(1).runId).not.toBe(provider.requestAt(0).runId)
  },
)
