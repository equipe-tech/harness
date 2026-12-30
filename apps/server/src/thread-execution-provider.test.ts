import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { AgentLoop } from '@harness/agent-loop/agent-loop'
import { ModelProvider } from '@harness/agent-loop/model-provider'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { ThreadId } from '@harness/contracts/ids'
import { runtimeToolDefinitions } from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, Layer, Option } from 'effect'

import {
  calls,
  scriptedProvider,
  stop,
  toolCall,
  withOtherProvider,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { boardTool } from './board-tool.ts'
import { failure, run, threadProject } from './scenario.test-utils.ts'
import { storedThread } from './thread-attempt.ts'
import { makeThreadEnvironment } from './thread-environment.ts'

const watchHost = {
  settled: () => undefined,
  changed: () => undefined,
  verify: () => Effect.void,
}

test('keeps the model settings and delegation rights of overlapping owners separate', () =>
  run(
    Effect.gen(function* () {
      const { database, id, directory } = yield* threadProject
      const thread = Option.getOrThrow(yield* storedThread(database, id))
      const provider = scriptedProvider([stop, stop], withOtherProvider)

      const tools = yield* runtimeToolDefinitions(database, withOtherProvider)

      const { runtime } = yield* makeThreadEnvironment(
        database,
        () => provider.layer,
        () => undefined,
        watchHost,
        directory,
        tools.loop,
      )

      const parent = yield* runtime({
        ...thread,
        speed: 'fast',
        systemPrompt: 'Coordinator prompt.',
      })

      const child = yield* runtime({
        ...thread,
        coordinator: id,
        model: 'stub-claude',
        thinking: 'high',
        systemPrompt: 'Worker prompt.',
      })

      for (const [owner, target] of [
        [child, ThreadId.make('child')],
        [parent, id],
      ] as const) {
        const loop = Context.get(owner, AgentLoop)

        yield* loop.submit(target, 'Inspect', 'Interrupt')

        yield* loop.run(target)
      }

      expect(
        provider.requests.map(({ model, thinking, speed, systemPrompt, tools }) => [
          model,
          thinking,
          speed,
          systemPrompt,
          tools.some(({ name }) => name === 'delegate'),
        ]),
      ).toEqual([
        ['stub-claude', 'high', 'standard', 'Worker prompt.', false],
        ['stub', 'low', 'fast', 'Coordinator prompt.', true],
      ])
    }),
  ))

const boardCheck = (key: string) => [
  calls(() => toolCall('exec', key, { code: 'text(typeof tools.board)' })),
  stop,
]

test('a coordinator loses the board tool in the next run after the board is turned off', () =>
  run(
    Effect.gen(function* () {
      const { database, id, directory } = yield* threadProject
      const thread = Option.getOrThrow(yield* storedThread(database, id))

      const provider = scriptedProvider(
        [...boardCheck('on'), ...boardCheck('off')],
        withOtherProvider,
      )

      let enabled = true

      const tools = yield* runtimeToolDefinitions(database, withOtherProvider, undefined, {
        tool: boardTool,
        enabled: () => enabled,
      })

      const { runtime } = yield* makeThreadEnvironment(
        database,
        () => provider.layer,
        () => undefined,
        watchHost,
        directory,
        tools.loop,
      )

      const services = yield* runtime(thread)
      const loop = Context.get(services, AgentLoop)

      const turn = loop
        .submit(id, 'Check the board.', 'Interrupt')
        .pipe(Effect.andThen(loop.run(id)))

      yield* turn

      enabled = false

      yield* turn

      const events = yield* Context.get(services, ThreadStore).read(id)

      expect(
        events.flatMap((event) =>
          event._tag === 'ToolCallFinished' ? [[event.toolCallId, event.outcome]] : [],
        ),
      ).toEqual([
        ['on', { _tag: 'Completed', content: 'Script completed.\nfunction' }],
        ['off', { _tag: 'Completed', content: 'Script completed.\nundefined' }],
      ])
    }),
  ))

test('releases old directories while active runs and recent visits keep their providers', async () => {
  const built: Array<string> = []
  const released: Array<string> = []
  const provider = scriptedProvider([])

  const providers = (cwd: string) =>
    Layer.effect(
      ModelProvider,
      Effect.acquireRelease(
        Effect.sync(() => built.push(cwd)),
        () => Effect.sync(() => released.push(cwd)),
      ).pipe(Effect.andThen(ModelProvider)),
    ).pipe(Layer.provide(provider.layer))

  await run(
    Effect.gen(function* () {
      const { fs, directory, database, id, cwd } = yield* threadProject
      const thread = Option.getOrThrow(yield* storedThread(database, id))

      const { runtime } = yield* makeThreadEnvironment(
        database,
        providers,
        () => undefined,
        watchHost,
        directory,
      )

      const visit = (path: string) => Effect.scoped(runtime({ ...thread, cwd: path }))
      const path = (index: number) => join(directory, String(index))

      yield* runtime(thread)

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* runtime({ ...thread, cwd: directory })

          for (let index = 0; index < 128; index++) {
            yield* fs.makeDirectory(path(index))

            yield* visit(path(index))
          }

          expect(released).toEqual([])
        }),
      )

      expect(released).toEqual([directory])

      yield* visit(path(0))

      yield* visit(cwd)

      expect(built).toHaveLength(130)
      expect(released).toEqual([directory, path(1)])

      yield* visit(path(1))

      expect(built.at(-1)).toBe(path(1))
      expect(released).toEqual([directory, path(1), path(2)])
    }),
  )

  expect(released.toSorted()).toEqual(built.toSorted())
})

test('retries a failed provider build on the next run', () =>
  run(
    Effect.gen(function* () {
      const { database, id, directory } = yield* threadProject
      const thread = Option.getOrThrow(yield* storedThread(database, id))
      const provider = scriptedProvider([])
      let attempts = 0

      const providers = () =>
        ++attempts === 1 ? Layer.effect(ModelProvider, Effect.fail('Unavailable')) : provider.layer

      const { runtime } = yield* makeThreadEnvironment(
        database,
        providers,
        () => undefined,
        watchHost,
        directory,
      )

      const failed = yield* Effect.result(Effect.scoped(runtime(thread)))

      expect(failure(failed)).toMatchObject({ reason: 'InvalidSettings' })

      yield* Effect.scoped(runtime(thread))

      expect(attempts).toBe(2)
    }),
  ))
