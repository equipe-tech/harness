import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { AgentLoop } from '@harness/agent-loop/agent-loop'
import { ProviderError } from '@harness/agent-loop/model-provider'
import { activeRun } from '@harness/agent-loop/thread-projections'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import {
  makeThreadAuthority,
  readStoredThread,
  ThreadCatalog,
  threadCatalogLayer,
} from '@harness/thread-runtime/thread-runtime'
import { Deferred, Effect, Fiber, Option, Queue, Result, Stream } from 'effect'
import type { Cause } from 'effect'
import { Statement } from 'effect/sql'

import {
  assistantText,
  hold,
  loopLayer,
  responseEnded,
  scriptedProvider,
  signal,
  toolCall,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import {
  createThread,
  failure,
  pollUntil,
  run,
  serve,
  startedInput,
  threadProject,
} from './scenario.test-utils.ts'
import { savedEvents } from './thread-attempt.ts'
import { makeThreadCancellation, registerRunOwner } from './thread-cancellation.ts'
import type { RunOwner } from './thread-cancellation.ts'
import { localWorkspace, WorkspaceReader } from './workspace.ts'

const fixture = (provider: ReturnType<typeof scriptedProvider>) =>
  Effect.gen(function* () {
    const { fs, directory, database, cwd, id } = yield* threadProject
    const execution = yield* serve(database, provider)

    const events = savedEvents(database, id)

    const live = execution.authority.isLive(id)

    const until = (done: (events: ReadonlyArray<ThreadEvent>, live: boolean) => boolean) =>
      pollUntil(Effect.all([events, live]), ([saved, active]) => done(saved, active)).pipe(
        Effect.map(([saved]) => saved),
      )

    const openRun = events.pipe(Effect.map((saved) => Option.getOrThrow(activeRun(saved))))

    const released = pollUntil(
      execution.authority.withOwnership(id, () => Effect.void).pipe(Effect.result),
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

      const other = yield* createThread(database, cwd)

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

      const otherRun = yield* savedEvents(database, other).pipe(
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
        Effect.provide(localWorkspace(database, execution.authority)),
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

      const refused = yield* execution.authority.withOwnership(id, () =>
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

test('separate databases isolate equal IDs and a restarted server recovers the interrupted run', () =>
  run(
    Effect.gen(function* () {
      const { database, id, cwd, directory } = yield* threadProject
      const sibling = join(directory, 'other.sqlite')
      const entered = yield* Deferred.make<void>()
      const provider = scriptedProvider([() => hold(entered)])
      const request = { id, inputId: InputId.make('shared'), text: 'Start.' }

      yield* ThreadCatalog.use((catalog) =>
        catalog.create({
          startId: id,
          cwd,
          model: 'stub',
          thinking: 'low',
          speed: 'standard',
          systemPrompt: '',
        }),
      ).pipe(Effect.provide(threadCatalogLayer(sibling)))

      const prior = yield* Effect.gen(function* () {
        const execution = yield* serve(database, provider)

        const other = yield* serve(
          sibling,
          scriptedProvider([() => Stream.make(assistantText('Finished.'), responseEnded())]),
        )

        yield* execution.submit(request)

        yield* Deferred.await(entered)

        expect(yield* other.submit(request)).toBe(request.inputId)

        yield* Stream.runDrain(other.follow({ id, after: 0, resume: false }))

        expect((yield* savedEvents(sibling, id)).at(-1)).toMatchObject({ _tag: 'RunEnded' })
        expect(yield* execution.authority.isLive(id)).toBe(true)
        expect(yield* other.authority.isLive(id)).toBe(false)

        return execution.authority
      }).pipe(Effect.scoped)

      expect(yield* prior.isLive(id)).toBe(false)

      expect(yield* Effect.flip(prior.withOwnership(id, () => Effect.void))).toMatchObject({
        reason: 'Unavailable',
      })

      const restarted = yield* serve(database, scriptedProvider([]))

      const reader = yield* WorkspaceReader.pipe(
        Effect.provide(localWorkspace(database, restarted.authority)),
      )

      const detail = yield* reader.GetThread({ id })

      expect(detail).toMatchObject({ status: 'Failed', failure: { reason: 'RunInterrupted' } })
      expect(yield* restarted.submit(request)).toBe(request.inputId)

      yield* restarted.cancel(id, provider.requestAt(0).runId)

      const events = yield* savedEvents(database, id)

      expect(cancelled(events)).toBe(true)
      expect(events.filter((event) => event._tag === 'InputQueued')).toHaveLength(1)
    }),
  ))

test('a delayed cancellation receipt leaves the replacement owner’s paused inbox open', () =>
  run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject
      const runId = RunId.make('cancelled')

      yield* ThreadStore.use((store) =>
        store.appendBatch(id, [
          ...startedInput(InputId.make('old'), runId),
          { _tag: 'RunCancelled', runId },
        ]),
      ).pipe(Effect.provide(ThreadStore.sqlite(database)))

      const stopped = yield* Deferred.make<void>()
      const reading = yield* Deferred.make<void>()
      const resume = yield* Deferred.make<void>()

      const original: RunOwner = {
        cancel: () => Deferred.succeed(stopped, undefined).pipe(Effect.asVoid),
        cancelInput: () => Effect.void,
        withdrawInput: () => Effect.void,
      }

      let owner = original
      const replacement = yield* Queue.unbounded<string, Cause.Done>()

      const { cancelRun } = makeThreadCancellation({
        database,
        read: (thread) => readStoredThread(database, thread),
        authority: yield* makeThreadAuthority,
        owner: () => owner,
        isRunning: () => false,
        pausedInbox: () => (owner === original ? undefined : replacement),
        ownershipChanged: () => undefined,
      })

      const pauseReceipt: Statement.Transformer = (statement) =>
        Deferred.isDoneUnsafe(stopped)
          ? Deferred.succeed(reading, undefined).pipe(
              Effect.andThen(Deferred.await(resume)),
              Effect.as(statement),
            )
          : Effect.succeed(statement)

      const stop = yield* cancelRun(id, runId).pipe(
        Effect.provideService(Statement.CurrentTransformer, pauseReceipt),
        Effect.forkChild,
      )

      yield* Deferred.await(reading)

      owner = { ...original }

      yield* Deferred.succeed(resume, undefined)

      expect(Option.getOrThrow(yield* Fiber.join(stop)).runId).toBe(runId)
      expect(yield* Queue.offer(replacement, 'resume')).toBe(true)
    }),
  ))

test('a delayed cancellation cannot use an old runtime after ownership changes', () =>
  run(
    Effect.gen(function* () {
      const id = ThreadId.make('handoff')
      const runId = RunId.make('resumed')
      const authority = yield* makeThreadAuthority
      const owners = new Map<ThreadId, RunOwner>()
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      yield* store.appendBatch(id, startedInput(InputId.make('first'), runId))

      const capture = Effect.gen(function* () {
        yield* registerRunOwner(owners, id, loop)

        return Option.getOrThrow(Option.fromUndefinedOr(owners.get(id))).cancel(runId)
      }).pipe(Effect.scoped)

      const delayed = yield* authority.withOwnership(id, () => capture)

      yield* authority.withOwnership(id, (owner) =>
        owner.trackRun(
          Effect.gen(function* () {
            yield* registerRunOwner(owners, id, loop)

            expect(yield* Effect.result(delayed)).toMatchObject({
              _tag: 'Failure',
              failure: { _tag: 'WorkspaceError', reason: 'Busy' },
            })

            expect((yield* store.read(id)).at(-1)).toMatchObject({ _tag: 'InputAccepted', runId })
          }).pipe(Effect.scoped),
        ),
      )
    }).pipe(Effect.provide(loopLayer(scriptedProvider([]).layer, []))),
  ))
