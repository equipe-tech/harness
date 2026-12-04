import { beforeAll, expect, test } from 'bun:test'

import { BunServices } from '@effect/platform-bun'
import type { ProviderEvent } from '@harness/agent-loop/model-provider'
import { Deferred, Effect, Fiber, Layer, Result, Stream } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { TestClock } from 'effect/testing'

import { assistant, readEvents, request, stubLayer, user } from './provider-claude.fixture.ts'

type HeldReply = { child: ChildProcessSpawner.ChildProcessHandle; line: string }

const replay = (handshake: 'import' | 'initialize', reply: 'late' | 'silent') => {
  const waiting = Deferred.makeUnsafe<HeldReply>()
  const release = Deferred.makeUnsafe<HeldReply>()

  const match =
    handshake === 'import'
      ? '"type":"result","subtype":"success","result":""'
      : '"resolvedModel":"stub-model"'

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
                Stream.filterEffect((line) =>
                  line.includes(match)
                    ? Deferred.succeed(waiting, { child, line }).pipe(Effect.map((held) => !held))
                    : Effect.succeed(true),
                ),
                Stream.merge(
                  Stream.fromEffect(Deferred.await(release)).pipe(
                    Stream.filter((held) => held.child === child),
                    Stream.map((held) => held.line),
                  ),
                  { haltStrategy: 'left' },
                ),
                Stream.map((line) => `${line}\n`),
                Stream.encodeText,
              ),
            }),
          ),
        ),
      ),
    ),
  ).pipe(Layer.provideMerge(BunServices.layer))

  const first = request([user('original')])

  const history = request(
    [
      ...first.messages,
      assistant(first, [
        {
          _tag: 'Reasoning',
          text: 'old thought',
          signature: { model: 'stub-model', value: 'keep-me' },
        },
      ]),
      user('import'),
    ],
    { model: handshake === 'import' ? 'stub-model' : 'stub-alias' },
  )

  return Effect.runPromise(
    Effect.gen(function* () {
      const response = yield* readEvents(history).pipe(Effect.result, Effect.forkChild)

      const { child, line } = yield* Deferred.await(waiting)

      yield* TestClock.adjust('4 seconds')

      if (reply === 'late') {
        yield* Deferred.succeed(release, { child, line })
      } else {
        yield* TestClock.adjust('26 seconds')
      }

      const result = yield* Fiber.join(response)
      const running = yield* child.isRunning

      return { result, running }
    }).pipe(Effect.provide(stubLayer({}, platform)), Effect.provide(TestClock.layer())),
  )
}

let scenarios: Awaited<ReturnType<typeof replayScenarios>>

const replayScenarios = () =>
  Promise.all([
    replay('import', 'late'),
    replay('initialize', 'late'),
    replay('import', 'silent'),
    replay('initialize', 'silent'),
  ])

beforeAll(async () => {
  scenarios = await replayScenarios()
})

const signedHistory: ProviderEvent = {
  _tag: 'ItemClosed',
  item: {
    _tag: 'AssistantText',
    text: '[{"type":"user","content":[{"type":"text","text":"original"}]},{"type":"assistant","content":[{"type":"thinking","thinking":"old thought","signature":"keep-me"}]}]',
  },
}

test('accepts import confirmation after four seconds of silence', () => {
  expect(Result.getOrThrow(scenarios[0].result)).toContainEqual(signedHistory)
})

test('accepts model resolution after four seconds of silence', () => {
  expect(Result.getOrThrow(scenarios[1].result)).toContainEqual(signedHistory)
})

test('fails with inactivity and retires the CLI without import confirmation at the deadline', () => {
  expect(scenarios[2]).toMatchObject({
    result: { _tag: 'Failure', failure: { reason: 'InactivityTimeout' } },
    running: false,
  })
})

test('fails with inactivity and retires the CLI without model resolution at the deadline', () => {
  expect(scenarios[3]).toMatchObject({
    result: { _tag: 'Failure', failure: { reason: 'InactivityTimeout' } },
    running: false,
  })
})
