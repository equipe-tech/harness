import { beforeAll, expect, test } from 'bun:test'

import { BunServices } from '@effect/platform-bun'
import type { ProviderEvent } from '@harness/agent-loop/model-provider'
import type { ModelMessage } from '@harness/agent-loop/thread-projections'
import { Effect, Fiber, Layer, Queue, Result, Stream } from 'effect'
import type { Duration } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { TestClock } from 'effect/testing'

import { assistant, readEvents, request, stubLayer, user } from './provider-claude.fixture.ts'

type HeldReply = {
  child: ChildProcessSpawner.ChildProcessHandle
  release: Effect.Effect<boolean>
}

const replayRequest = (model: string, middle: ReadonlyArray<ModelMessage> = []) => {
  const first = request([user('original')])

  return request(
    [
      ...first.messages,
      assistant(first, [
        {
          _tag: 'Reasoning',
          text: 'old thought',
          signature: { model: 'stub-model', value: 'keep-me' },
        },
        { _tag: 'AssistantText', text: 'first answer' },
      ]),
      ...middle,
      user('import'),
    ],
    { model },
  )
}

const replay = Effect.fnUntraced(function* (
  handshake: 'import' | 'initialize',
  reply: 'late' | 'silent' | 'two',
) {
  const waiting = yield* Queue.unbounded<HeldReply>()
  let remaining = reply === 'two' ? 2 : 1

  const match =
    handshake === 'import'
      ? '"type":"result","subtype":"success","result":""'
      : '"resolvedModel":"stub-model"'

  const platform = Layer.effect(
    ChildProcessSpawner.ChildProcessSpawner,
    Effect.map(ChildProcessSpawner.ChildProcessSpawner, (spawner) =>
      ChildProcessSpawner.make((command) =>
        spawner.spawn(command).pipe(
          Effect.flatMap((child) =>
            Effect.gen(function* () {
              const released = yield* Queue.unbounded<string>()

              const pass = Effect.fnUntraced(function* (line: string) {
                if (remaining === 0 || !line.includes(match)) {
                  return true
                }

                remaining--

                yield* Queue.offer(waiting, { child, release: Queue.offer(released, line) })

                return false
              })

              return ChildProcessSpawner.makeHandle({
                ...child,
                stdout: child.stdout.pipe(
                  Stream.decodeText(),
                  Stream.splitLines,
                  Stream.filterEffect(pass),
                  Stream.merge(Stream.fromQueue(released), { haltStrategy: 'left' }),
                  Stream.map((line) => `${line}\n`),
                  Stream.encodeText,
                ),
              })
            }),
          ),
        ),
      ),
    ),
  ).pipe(Layer.provideMerge(BunServices.layer))

  const followUp = request([user('follow-up')])

  const history = replayRequest(
    handshake === 'import' ? 'stub-model' : 'stub-alias',
    reply === 'two'
      ? [
          ...followUp.messages,
          assistant(followUp, [{ _tag: 'AssistantText', text: 'second answer' }]),
        ]
      : [],
  )

  const waitForReply = Effect.fnUntraced(function* (delay: Duration.Input) {
    const held = yield* Queue.take(waiting)

    yield* TestClock.adjust(delay)

    if (reply !== 'silent') {
      yield* held.release
    }

    return held.child
  })

  return yield* Effect.gen(function* () {
    const response = yield* readEvents(history).pipe(Effect.result, Effect.forkChild)
    const duration = { late: '29999 millis', silent: '30 seconds', two: '20 seconds' } as const
    const child = yield* waitForReply(duration[reply])

    if (reply === 'two') {
      yield* waitForReply('20 seconds')
    }

    const result = yield* Fiber.join(response)
    const running = yield* child.isRunning

    return { result, running }
  }).pipe(Effect.provide(stubLayer({}, platform)), Effect.provide(TestClock.layer()))
})

let scenarios: Awaited<ReturnType<typeof replayScenarios>>

const replayScenarios = () =>
  Promise.all([
    Effect.runPromise(replay('import', 'late')),
    Effect.runPromise(replay('initialize', 'late')),
    Effect.runPromise(replay('import', 'silent')),
    Effect.runPromise(replay('initialize', 'silent')),
    Effect.runPromise(replay('import', 'two')),
    Effect.runPromise(
      readEvents(replayRequest('stub-alias')).pipe(
        Effect.provide(stubLayer({ env: { STUB_REFUSE_INITIALIZE: '1' } })),
      ),
    ),
  ])

beforeAll(async () => {
  scenarios = await replayScenarios()
})

const signedHistory: ProviderEvent = {
  _tag: 'ItemClosed',
  item: {
    _tag: 'AssistantText',
    text: '[{"type":"user","content":[{"type":"text","text":"original"}]},{"type":"assistant","content":[{"type":"thinking","thinking":"old thought","signature":"keep-me"},{"type":"text","text":"first answer","cache_control":{"type":"ephemeral","ttl":"1h"}}]}]',
  },
  itemIndex: 0,
}

test('accepts import confirmation one millisecond before the deadline', () => {
  expect(Result.getOrThrow(scenarios[0].result)).toContainEqual(signedHistory)
})

test('accepts model resolution one millisecond before the deadline', () => {
  expect(Result.getOrThrow(scenarios[1].result)).toContainEqual(signedHistory)
})

test('fails with inactivity and retires the CLI without import confirmation at the deadline', () => {
  expect(scenarios[2]).toMatchObject({
    result: { _tag: 'Failure', failure: { reason: 'InactivityTimeout' } },
    running: false,
  })
})

test('replays thinking as text on alias refusal but times out and retires a quiet CLI', () => {
  expect(scenarios[5]).toContainEqual({
    _tag: 'ItemClosed',
    item: {
      _tag: 'AssistantText',
      text: '[{"type":"user","content":[{"type":"text","text":"original"}]},{"type":"assistant","content":[{"type":"text","text":"old thought"},{"type":"text","text":"first answer","cache_control":{"type":"ephemeral","ttl":"1h"}}]}]',
    },
    itemIndex: 0,
  })

  expect(scenarios[3]).toMatchObject({
    result: { _tag: 'Failure', failure: { reason: 'InactivityTimeout' } },
    running: false,
  })
})

test('gives each held history frame its own confirmation deadline', () => {
  expect(Result.getOrThrow(scenarios[4].result)).toContainEqual({
    _tag: 'ItemClosed',
    item: {
      _tag: 'AssistantText',
      text: '[{"type":"user","content":[{"type":"text","text":"original"}]},{"type":"assistant","content":[{"type":"thinking","thinking":"old thought","signature":"keep-me"},{"type":"text","text":"first answer"}]},{"type":"user","content":[{"type":"text","text":"follow-up"}]},{"type":"assistant","content":[{"type":"text","text":"second answer","cache_control":{"type":"ephemeral","ttl":"1h"}}]}]',
    },
    itemIndex: 0,
  })
})
