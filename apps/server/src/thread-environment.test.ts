import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { ModelProvider } from '@harness/agent-loop/model-provider'
import { ThreadCatalog, threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Effect, Layer, Option, Result } from 'effect'

import { scriptedProvider } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { git } from './git-checkout.ts'
import { failure, run, threadProject } from './scenario.test-utils.ts'
import { storedThread } from './thread-attempt.ts'
import { makeThreadEnvironment } from './thread-environment.ts'

const checkoutThread = Effect.gen(function* () {
  const { fs, database, id, cwd } = yield* threadProject
  const built: Array<string> = []
  const provider = scriptedProvider([])

  const providers = (path: string) =>
    Layer.effect(
      ModelProvider,
      Effect.andThen(
        Effect.sync(() => built.push(path)),
        ModelProvider,
      ),
    ).pipe(Layer.provide(provider.layer))

  yield* git(cwd, ['init', '--quiet'])

  const catalog = yield* ThreadCatalog.pipe(
    Effect.provide(yield* Layer.build(threadCatalogLayer(database))),
  )

  const { checkout, runtime } = yield* makeThreadEnvironment(database, providers, () => undefined)

  return {
    built,
    fs,
    cwd,
    runtime,
    switching: checkout.reserveSwitch(cwd, catalog),
    thread: Option.getOrThrow(yield* storedThread(database, id)),
  }
})

test('a runtime and a branch switch exclude each other until their scopes close', () =>
  run(
    Effect.gen(function* () {
      const { runtime, switching, thread } = yield* checkoutThread
      const start = runtime(thread)

      const duringRun = yield* Effect.scoped(
        Effect.andThen(start, Effect.result(Effect.scoped(switching))),
      )

      const duringSwitch = yield* Effect.scoped(
        Effect.andThen(
          switching,
          Effect.forEach(['stub', 'gone'], (model) =>
            Effect.result(Effect.scoped(runtime({ ...thread, model }))),
          ),
        ),
      )

      expect(failure(duringRun)).toMatchObject({ reason: 'OpenRun' })

      expect(duringSwitch.map(failure)).toMatchObject([{ reason: 'Busy' }, { reason: 'Busy' }])
      expect(Result.isSuccess(yield* Effect.result(Effect.scoped(start)))).toBe(true)
    }),
  ))

test('every start checks the working directory again and a rejected start frees the checkout', () =>
  run(
    Effect.gen(function* () {
      const { built, cwd, fs, runtime, switching, thread } = yield* checkoutThread
      const nested = join(cwd, 'client')
      const start = Effect.result(Effect.scoped(runtime({ ...thread, cwd: nested })))

      yield* fs.writeFileString(nested, 'not a directory')

      expect(failure(yield* start)).toMatchObject({ reason: 'InvalidSettings' })
      expect(built).toEqual([])

      yield* Effect.scoped(switching)

      yield* fs.remove(nested)

      yield* fs.makeDirectory(nested)

      expect(Result.isSuccess(yield* start)).toBe(true)

      yield* fs.remove(nested, { recursive: true })

      expect(failure(yield* start)).toMatchObject({ reason: 'InvalidSettings' })

      yield* Effect.scoped(switching)
    }),
  ))
