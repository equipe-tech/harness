import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { ProviderError } from '@harness/agent-loop/model-provider'
import { activeRun } from '@harness/agent-loop/thread-projections'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, RunId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import {
  ThreadCatalog,
  threadCatalogLayer,
  withThreadLock,
} from '@harness/thread-runtime/thread-runtime'
import {
  Context,
  Deferred,
  Effect,
  FileSystem,
  Layer,
  Option,
  Result,
  Schedule,
  Stream,
} from 'effect'
import type { Scope } from 'effect'

import {
  responseEnded,
  scriptedProvider,
  signal,
  toolCall,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { ThreadExecution, threadExecutionLayer } from './thread-execution.ts'

const fixture = (provider: ReturnType<typeof scriptedProvider>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-cancel-run-' })
    const database = join(directory, 'threads.sqlite')

    const id = yield* Effect.flatMap(ThreadCatalog, (catalog) =>
      catalog.create({
        cwd: directory,
        systemPrompt: 'Fixture system prompt.',
        model: 'stub',
        thinking: 'low',
        speed: 'standard',
        toolMode: 'code',
      }),
    ).pipe(Effect.provide(threadCatalogLayer(database)))

    const execution = Context.get(
      yield* Layer.build(
        threadExecutionLayer(database, () => provider.layer).pipe(Layer.provide(BunServices.layer)),
      ),
      ThreadExecution,
    )

    const events = Effect.flatMap(ThreadStore, (store) => store.read(id)).pipe(
      Effect.provide(ThreadStore.sqlite(database)),
    )

    const until = (done: (events: ReadonlyArray<ThreadEvent>) => boolean) =>
      events.pipe(Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: done }))

    const released = withThreadLock(database, id, Effect.void).pipe(
      Effect.retry(Schedule.spaced('20 millis')),
    )

    return { database, id, execution, events, until, released }
  })

const run = <A, E>(program: Effect.Effect<A, E, FileSystem.FileSystem | Scope.Scope>) =>
  Effect.runPromise(
    program.pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.timeout('30 seconds')),
  )

const cancelled = (events: ReadonlyArray<ThreadEvent>) =>
  events.some((event) => event._tag === 'RunCancelled') && Option.isNone(activeRun(events))

test('cancels a running browser run and releases the thread', async () => {
  const entered = Deferred.makeUnsafe<void>()

  const provider = scriptedProvider([
    () => Stream.fromEffect(signal(entered).pipe(Effect.andThen(Effect.never))),
  ])

  const { events, status } = await run(
    Effect.gen(function* () {
      const { id, execution, events, released } = yield* fixture(provider)

      yield* execution.submit({ id, inputId: InputId.make('long'), text: 'Run for a while.' })

      yield* Deferred.await(entered)

      yield* execution.cancel(id)

      yield* released

      return { events: yield* events, status: execution.status(id) }
    }),
  )

  expect(cancelled(events)).toBe(true)
  expect(status).toBeUndefined()
})

test('cancels a failed run that the server still holds and stops its cells', async () => {
  const provider = scriptedProvider([
    () =>
      Stream.make(
        toolCall('exec', 'pending', {
          code: '// @exec: {"yield_time_ms":0}\nawait tools.exec_command({ cmd: "sleep 30", yield_time_ms: 30000 })',
        }),
        responseEnded('ToolUse'),
      ),
    () => Stream.fail(new ProviderError({ reason: 'InvalidRequest', message: 'Fixture failure.' })),
  ])

  const { events, status } = await run(
    Effect.gen(function* () {
      const { id, execution, events, until, released } = yield* fixture(provider)

      yield* execution.submit({ id, inputId: InputId.make('start'), text: 'Start the cell.' })

      yield* until(
        (saved) =>
          Option.isSome(activeRun(saved)) &&
          execution.status(id, saved.at(-1)?.sequence) === 'Failed',
      )

      yield* execution.cancel(id)

      yield* released

      return { events: yield* events, status: execution.status(id) }
    }),
  )

  expect(cancelled(events)).toBe(true)

  expect(events).toContainEqual(
    expect.objectContaining({ _tag: 'CellEnded', status: 'Interrupted' }),
  )

  expect(status).toBeUndefined()
})

test('cancels an open run that no server process owns', async () => {
  const provider = scriptedProvider([])

  const result = await run(
    Effect.gen(function* () {
      const { database, id, execution, events } = yield* fixture(provider)

      yield* Effect.flatMap(ThreadStore, (store) =>
        Effect.gen(function* () {
          yield* store.append(id, {
            _tag: 'InputQueued',
            inputId: InputId.make('orphan'),
            text: 'Left open by a terminal.',
            delivery: 'FollowUp',
          })

          yield* store.append(id, {
            _tag: 'InputAccepted',
            inputId: InputId.make('orphan'),
            runId: RunId.make('orphan-run'),
          })
        }),
      ).pipe(Effect.provide(ThreadStore.sqlite(database)))

      const busy = yield* withThreadLock(database, id, execution.cancel(id).pipe(Effect.result))

      yield* execution.cancel(id)

      return { busy, events: yield* events }
    }),
  )

  expect(Result.isFailure(result.busy) ? result.busy.failure : undefined).toMatchObject({
    _tag: 'WorkspaceError',
    reason: 'Busy',
  })

  expect(cancelled(result.events)).toBe(true)
})
