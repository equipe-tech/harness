import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { AgentLoop } from '@harness/agent-loop/agent-loop'
import { ModelProvider } from '@harness/agent-loop/model-provider'
import { activeRun } from '@harness/agent-loop/thread-projections'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { runtimeToolDefinitions, withThreadLock } from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, Layer, Option, Result, Stream } from 'effect'

import {
  assistantText,
  responseEnded,
  scriptedProvider,
  stop,
  withOtherProvider,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { failure, pollUntil, run, threadProject } from './scenario.test-utils.ts'
import { storedThread } from './thread-attempt.ts'
import { makeThreadEnvironment } from './thread-environment.ts'
import { ThreadExecution, threadExecutionLayer } from './thread-execution.ts'

const endedRuns = (events: ReadonlyArray<ThreadEvent>) =>
  events.filter((event) => event._tag === 'RunEnded').length

test('keeps the provider of a working directory across runs', async () => {
  const provider = scriptedProvider([
    () => Stream.make(assistantText('First answer.'), responseEnded()),
    () => Stream.make(assistantText('Second answer.'), responseEnded()),
  ])

  const lifecycle: Array<string> = []

  const providers = (cwd: string) =>
    Layer.effect(
      ModelProvider,
      Effect.acquireRelease(
        Effect.sync(() => lifecycle.push(`built ${cwd}`)),
        () => Effect.sync(() => lifecycle.push(`released ${cwd}`)),
      ).pipe(Effect.andThen(ModelProvider)),
    ).pipe(Layer.provide(provider.layer))

  const observed = await run(
    Effect.gen(function* () {
      const { database, cwd, id } = yield* threadProject

      const execution = yield* Layer.build(
        threadExecutionLayer(database, providers).pipe(Layer.provide(BunServices.layer)),
      ).pipe(Effect.map(Context.get(ThreadExecution)))

      const events = Effect.flatMap(ThreadStore, (store) => store.read(id)).pipe(
        Effect.provide(ThreadStore.sqlite(database)),
      )

      const ended = (count: number) =>
        pollUntil(
          Effect.all([events, withThreadLock(database, id, Effect.void).pipe(Effect.result)]),
          ([saved, lock]) =>
            endedRuns(saved) === count && Option.isNone(activeRun(saved)) && Result.isSuccess(lock),
        )

      yield* execution.submit({ id, inputId: InputId.make('first'), text: 'First question.' })

      yield* ended(1)

      yield* execution.submit({ id, inputId: InputId.make('second'), text: 'Second question.' })

      yield* ended(2)

      return { cwd, lifecycle: [...lifecycle], requests: provider.requests.length }
    }),
  )

  expect(observed.requests).toBe(2)
  expect(observed.lifecycle).toEqual([`built ${observed.cwd}`])
})

test('keeps the model settings and delegation rights of overlapping owners separate', () =>
  run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject
      const thread = Option.getOrThrow(yield* storedThread(database, id))
      const provider = scriptedProvider([stop, stop], withOtherProvider)

      const tools = yield* runtimeToolDefinitions(database, withOtherProvider)

      const { runtime } = yield* makeThreadEnvironment(
        database,
        () => provider.layer,
        () => undefined,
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
      const { runtime } = yield* makeThreadEnvironment(database, providers, () => undefined)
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
      const { database, id } = yield* threadProject
      const thread = Option.getOrThrow(yield* storedThread(database, id))
      const provider = scriptedProvider([])
      let attempts = 0

      const providers = () =>
        ++attempts === 1 ? Layer.effect(ModelProvider, Effect.fail('Unavailable')) : provider.layer

      const { runtime } = yield* makeThreadEnvironment(database, providers, () => undefined)

      const failed = yield* Effect.result(Effect.scoped(runtime(thread)))

      expect(failure(failed)).toMatchObject({ reason: 'InvalidSettings' })

      yield* Effect.scoped(runtime(thread))

      expect(attempts).toBe(2)
    }),
  ))
