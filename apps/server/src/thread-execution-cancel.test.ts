import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { ProviderError } from '@harness/agent-loop/model-provider'
import { activeRun } from '@harness/agent-loop/thread-projections'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import {
  ThreadCatalog,
  threadCatalogLayer,
  threadRunIsLive,
  withThreadLock,
} from '@harness/thread-runtime/thread-runtime'
import { Deferred, Effect, Option, Queue, Result, Stream } from 'effect'

import {
  assistantText,
  hold,
  responseEnded,
  scriptedProvider,
  signal,
  toolCall,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { failure, pollUntil, run, serve, threadProject } from './scenario.test-utils.ts'
import { localWorkspace, WorkspaceReader } from './workspace.ts'

const fixture = (provider: ReturnType<typeof scriptedProvider>) =>
  Effect.gen(function* () {
    const { fs, directory, database, cwd, id } = yield* threadProject
    const execution = yield* serve(database, provider)

    const events = Effect.flatMap(ThreadStore, (store) => store.read(id)).pipe(
      Effect.provide(ThreadStore.sqlite(database)),
    )

    const live = threadRunIsLive(database, id)

    const until = (done: (events: ReadonlyArray<ThreadEvent>, live: boolean) => boolean) =>
      pollUntil(Effect.all([events, live]), ([saved, active]) => done(saved, active)).pipe(
        Effect.map(([saved]) => saved),
      )

    const openRun = events.pipe(Effect.map((saved) => Option.getOrThrow(activeRun(saved))))

    const released = pollUntil(
      withThreadLock(database, id, Effect.void).pipe(Effect.result),
      Result.isSuccess,
    )

    return { fs, directory, database, cwd, id, execution, events, live, until, openRun, released }
  })

const cancelled = (events: ReadonlyArray<ThreadEvent>) =>
  events.some((event) => event._tag === 'RunCancelled') && Option.isNone(activeRun(events))

test('cancels the displayed running run and ignores a stale run ID', async () => {
  const entered = Deferred.makeUnsafe<void>()

  const provider = scriptedProvider([
    () => Stream.fromEffect(signal(entered).pipe(Effect.andThen(Effect.never))),
  ])

  const result = await run(
    Effect.gen(function* () {
      const { id, execution, events, live, openRun, released } = yield* fixture(provider)

      yield* execution.submit({ id, inputId: InputId.make('long'), text: 'Run for a while.' })

      yield* Deferred.await(entered)

      const runId = yield* openRun

      yield* execution.cancel(id, RunId.make('earlier-run'))

      const afterStale = yield* events

      yield* execution.cancel(id, runId)

      yield* released

      return { afterStale, events: yield* events, live: yield* live }
    }),
  )

  expect(result.afterStale.some((event) => event._tag === 'RunCancelled')).toBe(false)
  expect(cancelled(result.events)).toBe(true)
  expect(result.live).toBe(false)
})

test('reports work until the last of two overlapping runs ends', async () => {
  const entered = Deferred.makeUnsafe<void>()
  const release = Deferred.makeUnsafe<void>()
  const held = Deferred.makeUnsafe<void>()

  const provider = scriptedProvider([
    () =>
      Stream.fromEffect(signal(entered).pipe(Effect.andThen(Deferred.await(release)))).pipe(
        Stream.drain,
        Stream.concat(Stream.make(assistantText('Finished.'), responseEnded())),
      ),
    () => hold(held),
  ])

  const states = await run(
    Effect.gen(function* () {
      const { database, cwd, id, execution, live } = yield* fixture(provider)
      const working = yield* Queue.unbounded<boolean>()

      const other = yield* Effect.flatMap(ThreadCatalog, (catalog) =>
        catalog.create({
          cwd,
          systemPrompt: 'Fixture system prompt.',
          model: 'stub',
          thinking: 'low',
          speed: 'standard',
        }),
      ).pipe(Effect.provide(threadCatalogLayer(database)))

      yield* execution.working.pipe(
        Stream.runForEach((state) => Queue.offer(working, state)),
        Effect.forkScoped,
      )

      const before = yield* Queue.take(working)

      yield* execution.submit({ id, inputId: InputId.make('finish'), text: 'Finish soon.' })

      yield* Deferred.await(entered)

      const during = yield* Queue.take(working)

      yield* execution.submit({ id: other, inputId: InputId.make('hold'), text: 'Run on.' })

      yield* Deferred.await(held)

      expect(yield* execution.activeRuns).toBe(2)

      yield* Deferred.succeed(release, undefined)

      yield* pollUntil(live, (active) => !active)

      const afterFirst = yield* Queue.poll(working)

      const otherRun = yield* Effect.flatMap(ThreadStore, (store) => store.read(other)).pipe(
        Effect.provide(ThreadStore.sqlite(database)),
        Effect.map((saved) => Option.getOrThrow(activeRun(saved))),
      )

      yield* execution.cancel(other, otherRun)

      return [before, during, afterFirst, yield* Queue.take(working)]
    }),
  )

  expect(states).toEqual([false, true, Option.none(), false])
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

  const { events, before, after, runId } = await run(
    Effect.gen(function* () {
      const { database, id, execution, events, until, released } = yield* fixture(provider)

      const detail = WorkspaceReader.use((reader) => reader.GetThread({ id })).pipe(
        Effect.provide(localWorkspace(database)),
      )

      yield* execution.submit({ id, inputId: InputId.make('start'), text: 'Start the cell.' })

      const failed = yield* until(
        (saved, live) => !live && saved.some((event) => event._tag === 'RunPaused'),
      )

      const runId = Option.getOrThrow(activeRun(failed))
      const before = yield* detail

      yield* execution.cancel(id, runId)

      yield* released

      return {
        before,
        after: yield* detail,
        runId,
        events: yield* events,
      }
    }),
  )

  expect(before.status).toBe('Failed')
  expect(before.runId).toBe(runId)
  expect(after.status).toBe('Idle')
  expect(after.failure).toBeUndefined()
  expect(after.runId).toBeUndefined()
  expect(cancelled(events)).toBe(true)

  expect(events).toContainEqual(
    expect.objectContaining({ _tag: 'CellEnded', status: 'Interrupted' }),
  )
})

test('cancels an open saved run after its working directory is gone', async () => {
  const provider = scriptedProvider([])
  const orphan = RunId.make('orphan-run')

  const result = await run(
    Effect.gen(function* () {
      const { fs, database, cwd, id, execution, events } = yield* fixture(provider)

      yield* Effect.flatMap(ThreadStore, (store) =>
        Effect.gen(function* () {
          yield* store.append(id, {
            _tag: 'InputQueued',
            attachments: [],
            mentions: [],
            inputId: InputId.make('orphan'),
            text: 'Left open by a terminal.',
            delivery: 'FollowUp',
          })

          yield* store.append(id, {
            _tag: 'InputAccepted',
            inputId: InputId.make('orphan'),
            runId: orphan,
          })
        }),
      ).pipe(Effect.provide(ThreadStore.sqlite(database)))

      const before = yield* events

      const refused = yield* withThreadLock(
        database,
        id,
        Effect.zip(execution.cancel(id, orphan).pipe(Effect.result), events),
      )

      yield* fs.remove(cwd, { recursive: true })

      yield* execution.cancel(id, orphan)

      return { before, refused, events: yield* events }
    }),
  )

  expect(failure(result.refused[0])).toMatchObject({ _tag: 'WorkspaceError', reason: 'Busy' })
  expect(result.refused[1]).toEqual(result.before)
  expect(cancelled(result.events)).toBe(true)
})

test('rejects an unknown thread without creating its lock file', async () => {
  const provider = scriptedProvider([])

  const result = await run(
    Effect.gen(function* () {
      const { fs, directory, execution } = yield* fixture(provider)
      const locks = join(directory, 'thread-locks')
      const before = (yield* fs.exists(locks)) ? yield* fs.readDirectory(locks) : []

      const unknown = yield* execution
        .cancel(ThreadId.make('missing-thread'), RunId.make('missing-run'))
        .pipe(Effect.result)

      const after = (yield* fs.exists(locks)) ? yield* fs.readDirectory(locks) : []

      return { unknown, before, after }
    }),
  )

  expect(failure(result.unknown)).toMatchObject({ _tag: 'WorkspaceError', reason: 'NotFound' })
  expect(result.after).toEqual(result.before)
})
