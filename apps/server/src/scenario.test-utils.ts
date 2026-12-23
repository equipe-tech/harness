import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import type { ModelRequest } from '@harness/agent-loop/model-provider'
import type { SubmitThreadInput } from '@harness/contracts/workspace-rpc'
import { ThreadCatalog, threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Context, Deferred, Effect, FileSystem, Layer, Result, Schedule, Stream } from 'effect'
import type { Scope } from 'effect'
import { TestClock } from 'effect/testing'

import { responseEnded } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import type { scriptedProvider } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { ThreadExecution, threadExecutionLayer } from './thread-execution.ts'

export const run = <A, E>(program: Effect.Effect<A, E, FileSystem.FileSystem | Scope.Scope>) =>
  Effect.runPromise(
    program.pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.timeout('30 seconds')),
  )

export const runTimed = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.scoped, Effect.provide(TestClock.layer()), Effect.timeout('30 seconds'))

export const failure = (result: Result.Result<unknown, unknown>) =>
  Result.isFailure(result) ? result.failure : undefined

export const threadProject = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-thread-' })
  const database = join(directory, 'threads.sqlite')
  const cwd = join(directory, 'project')

  yield* fs.makeDirectory(cwd)

  const id = yield* Effect.flatMap(ThreadCatalog, (catalog) =>
    catalog.create({
      cwd,
      systemPrompt: 'Fixture system prompt.',
      model: 'stub',
      thinking: 'low',
      speed: 'standard',
    }),
  ).pipe(Effect.provide(threadCatalogLayer(database)))

  return { fs, directory, database, cwd, id }
})

export const serve = (database: string, provider: ReturnType<typeof scriptedProvider>) =>
  Layer.build(
    threadExecutionLayer(database, () => provider.layer).pipe(Layer.provide(BunServices.layer)),
  ).pipe(Effect.map(Context.get(ThreadExecution)))

export const pollUntil = <A, E, R>(read: Effect.Effect<A, E, R>, done: (value: A) => boolean) =>
  read.pipe(Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: done }))

export const submitWhenParked = (
  execution: ThreadExecution['Service'],
  request: SubmitThreadInput,
) =>
  execution.submit(request).pipe(
    Effect.retry({
      while: ({ reason }) => reason === 'Busy',
      schedule: Schedule.spaced('20 millis'),
    }),
  )

export const capture = (requested: Deferred.Deferred<ModelRequest>) => (request: ModelRequest) =>
  Stream.fromEffect(Deferred.succeed(requested, request)).pipe(
    Stream.drain,
    Stream.concat(Stream.make(responseEnded())),
  )
