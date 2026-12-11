import { expect, test } from 'bun:test'

import { BunServices } from '@effect/platform-bun'
import { Effect, Layer, Stream } from 'effect'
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
