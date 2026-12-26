import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { AgentLoop } from '@harness/agent-loop/agent-loop'
import type { ModelProvider } from '@harness/agent-loop/model-provider'
import { threadDatabaseWorkers, threadDatabaseWriter } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { RunId, ThreadId } from '@harness/contracts/ids'
import { Context, Effect, FileSystem, Layer, Stream } from 'effect'
import type { Scope } from 'effect'
import { SqlClient } from 'effect/sql'

import {
  assistantText,
  responseEnded,
  scriptedProvider,
} from '../../agent-loop/src/agent-loop.fixture.ts'
import { RunObserver } from './run-observation.ts'
import { makeThreadRuntime, workToolServices } from './thread-runtime.ts'

const configuration = {
  model: 'stub',
  thinking: 'low',
  speed: 'standard',
  systemPrompt: 'Answer.',
} as const

const ended = { _tag: 'RunEnded', runId: RunId.make('run') } as const

const environment = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped()
  const filename = join(directory, 'threads.sqlite')
  const workers = yield* Layer.build(threadDatabaseWorkers(filename))

  const tools = yield* Layer.build(workToolServices(filename)).pipe(Effect.provideContext(workers))
  const build = yield* makeThreadRuntime(filename).pipe(Effect.provideContext(workers))

  const start = (
    observe: RunObserver['Service'],
    provider: Layer.Layer<ModelProvider> = scriptedProvider([]).layer,
  ) =>
    Effect.gen(function* () {
      const services = Context.mergeAll(workers, tools, yield* Layer.build(provider))

      return yield* build(directory, configuration).pipe(
        Effect.provideContext(Context.add(services, RunObserver, observe)),
      )
    })

  return { filename, start, workers }
})

const run = <E>(scenario: Effect.Effect<void, E, FileSystem.FileSystem | Scope.Scope>) =>
  scenario.pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

test('a run that cannot open the event store leaves the environment ready for the next run', () =>
  run(
    Effect.gen(function* () {
      const { filename, start, workers } = yield* environment

      const execute = (statement: string) =>
        Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(statement)).pipe(
          Effect.provide(threadDatabaseWriter(filename)),
          Effect.provideContext(workers),
        )

      yield* execute('CREATE VIEW thread_events AS SELECT 1 AS thread_id')

      expect(yield* Effect.flip(Effect.scoped(start(() => undefined)))).toMatchObject({
        _tag: 'ThreadStoreError',
        operation: 'open',
      })

      yield* execute('DROP VIEW thread_events')

      const store = Context.get(yield* start(() => undefined), ThreadStore)
      const id = ThreadId.make('recovered')

      yield* store.append(id, ended)

      expect(yield* store.read(id)).toMatchObject([{ sequence: 1, _tag: 'RunEnded' }])
    }),
  ))

test('a later run answers through its own provider and reports only to its own observer', () =>
  run(
    Effect.gen(function* () {
      const { start } = yield* environment

      const answer = (name: string) =>
        Effect.gen(function* () {
          const id = ThreadId.make(name)
          const threads = new Set<string>()
          const texts: Array<string> = []

          const provider = scriptedProvider([
            () => Stream.make(assistantText(`from ${name}`), responseEnded()),
          ])

          const context = yield* start((output) => {
            threads.add(output.threadId)

            if (output._tag === 'EventAppended' && output.event._tag === 'ItemCompleted') {
              texts.push(JSON.stringify(output.event.item))
            }
          }, provider.layer)

          const loop = Context.get(context, AgentLoop)

          yield* loop.submit(id, 'Hello', 'Interrupt')

          yield* loop.run(id)

          return { threads, texts }
        }).pipe(Effect.scoped)

      const first = yield* answer('first')
      const second = yield* answer('second')

      expect([...first.threads]).toEqual(['first'])
      expect(first.texts).toEqual([expect.stringContaining('from first')])
      expect([...second.threads]).toEqual(['second'])
      expect(second.texts).toEqual([expect.stringContaining('from second')])
    }),
  ))
