import { expect, test } from 'bun:test'

import { BunServices } from '@effect/platform-bun'
import { ModelProvider } from '@harness/agent-loop/model-provider'
import { activeRun } from '@harness/agent-loop/thread-projections'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { withThreadLock } from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, Layer, Option, Result, Stream } from 'effect'

import {
  assistantText,
  responseEnded,
  scriptedProvider,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { pollUntil, run, threadProject } from './scenario.test-utils.ts'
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
