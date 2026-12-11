import { expect, test } from 'bun:test'

import { BunServices } from '@effect/platform-bun'
import { ModelProvider } from '@harness/agent-loop/model-provider'
import { Deferred, Effect, Layer, Stream } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { TestClock } from 'effect/testing'

import {
  assistant,
  outcome,
  readEvents,
  request,
  stubLayer,
  toolResponse,
  user,
} from './provider-claude.fixture.ts'

const timedStub = (frame: (line: string) => Stream.Stream<string>) => {
  const platform = Layer.effect(
    ChildProcessSpawner.ChildProcessSpawner,
    Effect.map(ChildProcessSpawner.ChildProcessSpawner, (spawner) =>
      ChildProcessSpawner.make((command) =>
        spawner.spawn(command).pipe(
          Effect.map((child) =>
            ChildProcessSpawner.makeHandle({
              ...child,
              stdout: child.stdout.pipe(
                Stream.decodeText(),
                Stream.splitLines,
                Stream.flatMap(frame),
                Stream.map((line) => `${line}\n`),
                Stream.encodeText,
              ),
            }),
          ),
        ),
      ),
    ),
  ).pipe(Layer.provideMerge(BunServices.layer))

  return stubLayer({}, platform)
}

const serialHandoff = Effect.gen(function* () {
  const first = request([user('serial')])

  yield* readEvents(first)

  return yield* readEvents(
    request([
      ...first.messages,
      assistant(first, [toolResponse(0), toolResponse(1)]),
      outcome(0, 'first'),
      outcome(1, 'second'),
    ]),
  )
}).pipe(
  Effect.provide(
    timedStub((line) => {
      if (line.includes('"request_id":"mcp-11"')) {
        return Stream.fromEffect(Effect.as(TestClock.adjust('2 seconds'), line))
      }

      if (line.includes('"type":"message_start"')) {
        return Stream.fromEffect(Effect.as(TestClock.adjust('7 millis'), line))
      }

      if (line.includes('"type":"message_stop"')) {
        return Stream.fromEffect(Effect.as(TestClock.adjust('13 millis'), line))
      }

      return Stream.succeed(line)
    }),
  ),
)

test('times the next response from the final serial MCP reply, not the first reply', async () => {
  const events = await Effect.runPromise(serialHandoff.pipe(Effect.provide(TestClock.layer())))

  expect(events.at(-1)).toMatchObject({
    _tag: 'ResponseEnded',
    timing: { timeToFirstTokenMs: 7, generationMs: 13 },
  })
})

const slowConsumer = Effect.gen(function* () {
  const paused = yield* Deferred.make<void>()
  const queued = yield* Deferred.make<void>()

  const layer = timedStub((line) => {
    if (line.includes('"type":"content_block_delta"')) {
      return Stream.fromEffect(Effect.as(TestClock.adjust('11 millis'), line))
    }

    if (line.includes('"type":"content_block_stop"')) {
      return Stream.fromEffect(
        Deferred.await(paused).pipe(Effect.andThen(TestClock.adjust('23 millis')), Effect.as(line)),
      )
    }

    if (line.includes('"type":"result"')) {
      return Stream.succeed(line).pipe(
        Stream.concat(Stream.fromEffectDrain(Deferred.succeed(queued, undefined))),
      )
    }

    return Stream.succeed(line)
  })

  const hold = Effect.gen(function* () {
    yield* Deferred.succeed(paused, undefined)

    yield* Deferred.await(queued)

    yield* TestClock.adjust('1 second')
  })

  return yield* Effect.gen(function* () {
    const provider = yield* ModelProvider

    return yield* provider.stream(request([user('follow-up')])).pipe(
      Stream.tap((event) => (event._tag === 'TextDelta' ? hold : Effect.void)),
      Stream.runCollect,
    )
  }).pipe(Effect.provide(layer))
})

test('excludes consumer delay after the first delta from Claude generation time', async () => {
  const events = await Effect.runPromise(slowConsumer.pipe(Effect.provide(TestClock.layer())))

  expect(events.at(-1)).toMatchObject({
    _tag: 'ResponseEnded',
    timing: { timeToFirstTokenMs: 11, generationMs: 23 },
  })
})
