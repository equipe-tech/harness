import type { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { InputId } from '@harness/contracts/ids'
import type { RunId } from '@harness/contracts/ids'
import { Deferred, Effect, Fiber, Layer, Schema, Stream } from 'effect'

import {
  exec,
  loopLayer,
  responseEnded,
  scriptedProvider,
  stop,
  testTool,
  thread,
  toolCall,
} from './agent-loop.fixture.ts'
import { AgentLoop } from './agent-loop.ts'
import { ModelProvider } from './model-provider.ts'
import { stagedThreadScenario } from './staged-thread.fixture.ts'
import { TaskDelegation } from './task-delegation.ts'
import { projectThreadRun } from './thread-status.ts'
import { ThreadStore } from './thread-store.ts'
import { defineTool } from './tool-registry.ts'

const cancel = (db: Database, runId: RunId) =>
  db
    .query(
      'INSERT INTO thread_events (thread_id, sequence, recorded_at, payload) SELECT ?, MAX(sequence) + 1, 0, ? FROM thread_events WHERE thread_id = ?',
    )
    .run(thread, JSON.stringify({ _tag: 'RunCancelled', runId }), thread)

test('a committed nested start does not authorize an effect after cancellation by another writer', () =>
  stagedThreadScenario((store, db) => {
    const launches: Array<string> = []

    const provider = scriptedProvider([
      ({ runId }) => {
        cancel(db, runId)

        return Stream.make(exec('cell', 'await tools.mark({})'), responseEnded('ToolUse'))
      },
      stop,
    ])

    const mark = testTool('mark', {
      lockMode: 'none',
      run: () => Effect.sync(() => launches.push('mark')),
    })

    return Effect.gen(function* () {
      const loop = yield* AgentLoop

      yield* store.own(thread)

      yield* loop.submit(thread, 'begin', 'Interrupt')

      yield* loop.run(thread)

      const saved = yield* store.read(thread)

      expect(launches).toEqual([])
      expect(provider.requests).toHaveLength(1)

      expect(
        saved.find((event) => event._tag === 'ToolCallFinished' && event.nested),
      ).toMatchObject({
        outcome: { _tag: 'Cancelled' },
      })

      expect(projectThreadRun(saved)).toEqual({ lastRunId: provider.requestAt(0).runId })
    }).pipe(Effect.provide(loopLayer(provider.layer, [mark], Layer.succeed(ThreadStore, store))))
  }))

test('a tool waiting to commit cannot start after a second connection cancels the run', () =>
  stagedThreadScenario((store, db) => {
    const launches: Array<string> = []

    const provider = scriptedProvider([
      () => Stream.make(exec('cell', 'await tools.launch({})'), responseEnded('ToolUse')),
      stop,
    ])

    const launch = defineTool({
      name: 'launch',
      description: 'Commit a delayed operation.',
      outputSchema: Schema.Json,
      inputSchema: Schema.Struct({}),
      lockMode: 'exclusive',
      yieldOnStop: true,
      run: (_args, { runId }, control) =>
        Effect.gen(function* () {
          if (!control) {
            return yield* Effect.die('Missing stop control')
          }

          cancel(db, runId)

          return yield* control.commit(() => Effect.sync(() => launches.push('launch')))
        }),
    })

    return Effect.gen(function* () {
      const loop = yield* AgentLoop

      yield* store.own(thread)

      yield* loop.submit(thread, 'start', 'Interrupt')

      yield* loop.run(thread)

      expect(launches).toEqual([])
      expect(provider.requests).toHaveLength(1)

      expect(
        (yield* store.read(thread)).find(
          (event) => event._tag === 'ToolCallFinished' && event.nested,
        ),
      ).toMatchObject({
        outcome: { _tag: 'Cancelled' },
      })
    }).pipe(Effect.provide(loopLayer(provider.layer, [launch], Layer.succeed(ThreadStore, store))))
  }))

const ask = toolCall('ask', 'question', { questions: [{ question: 'Which?' }] })
const delegate = toolCall('delegate', 'task', { task: 'Inspect the files.' })

test.each([
  { call: ask, name: 'a question' },
  { call: delegate, name: 'a delegation' },
])('cannot publish $name when another writer cancels during provider release', ({ call }) =>
  stagedThreadScenario((store, db) => {
    const provider = scriptedProvider([() => Stream.make(call, responseEnded('ToolUse')), stop])

    const released = Layer.effect(
      ModelProvider,
      Effect.map(ModelProvider, (service) => ({
        ...service,
        releaseSession: () =>
          Effect.sync(() => {
            cancel(db, provider.requestAt(0).runId)
          }),
      })),
    ).pipe(Layer.provide(provider.layer))

    return Effect.gen(function* () {
      const loop = yield* AgentLoop

      yield* store.own(thread)

      yield* loop.submit(thread, 'go', 'Interrupt')

      yield* loop.run(thread)

      const saved = yield* store.read(thread)

      yield* loop.run(thread)

      expect(yield* store.read(thread)).toEqual(saved)

      expect(saved.map((event) => event._tag)).toEqual([
        'InputQueued',
        'InputAccepted',
        'ItemCompleted',
        'RunCancelled',
        'ResponseEnded',
        'ToolCallFinished',
      ])

      expect(saved.at(-1)).toMatchObject({ outcome: { _tag: 'Cancelled' } })
      expect(provider.requests).toHaveLength(1)
    }).pipe(
      Effect.provide(
        loopLayer(released, [], Layer.succeed(ThreadStore, store)).pipe(
          Layer.provide(TaskDelegation.layer()),
        ),
      ),
    )
  }),
)

test('a cancellation can commit while provider release is blocked and suppresses the pending wait', () =>
  stagedThreadScenario((store) => {
    const entered = Deferred.makeUnsafe<void>()
    const release = Deferred.makeUnsafe<void>()
    const cancelled = Deferred.makeUnsafe<void>()
    const provider = scriptedProvider([() => Stream.make(ask, responseEnded('ToolUse'))])

    const releasing = Layer.effect(
      ModelProvider,
      Effect.map(ModelProvider, (service) => ({
        ...service,
        releaseSession: () =>
          Effect.andThen(Deferred.succeed(entered, undefined), Deferred.await(release)),
      })),
    ).pipe(Layer.provide(provider.layer))

    return Effect.gen(function* () {
      const loop = yield* AgentLoop

      yield* store.own(thread, (event) => {
        if (event._tag === 'RunCancelled') {
          Deferred.doneUnsafe(cancelled, Effect.void)
        }
      })

      yield* loop.submit(thread, 'go', 'Interrupt')

      const run = yield* Effect.forkChild(loop.run(thread))

      yield* Deferred.await(entered)

      const stopping = yield* Effect.forkChild(loop.cancel(thread))

      yield* Deferred.await(cancelled)

      yield* Deferred.succeed(release, undefined)

      yield* Fiber.joinAll([run, stopping])

      expect((yield* store.read(thread)).slice(-3)).toMatchObject([
        { _tag: 'RunCancelled' },
        { _tag: 'ResponseEnded' },
        { _tag: 'ToolCallFinished', outcome: { _tag: 'Cancelled' } },
      ])
    }).pipe(Effect.provide(loopLayer(releasing, [], Layer.succeed(ThreadStore, store))))
  }))

test('a concurrent cancellation keeps interrupt input for a new run instead of reopening the old one', () =>
  stagedThreadScenario((store, db) => {
    const provider = scriptedProvider([() => Stream.make(responseEnded()), stop])

    const fresh = InputId.make('second')

    const guarded = ThreadStore.of({
      ...store,
      appendBatch: (id, events, output, ifActive) =>
        Effect.suspend(() => {
          const next = events[0]

          if (
            next?._tag === 'InputAccepted' &&
            next.inputId === fresh &&
            next.runId === provider.requestAt(0).runId
          ) {
            cancel(db, next.runId)
          }

          return store.appendBatch(id, events, output, ifActive)
        }),
    })

    return Effect.gen(function* () {
      const loop = yield* AgentLoop

      yield* store.own(thread, (event) => {
        if (event._tag === 'InputAccepted' && event.inputId !== fresh) {
          db.run(
            'INSERT INTO thread_events (thread_id, sequence, recorded_at, payload) VALUES (?, ?, 0, ?)',
            [
              thread,
              event.sequence + 1,
              JSON.stringify({
                _tag: 'InputQueued',
                inputId: fresh,
                delivery: 'Interrupt',
                text: 'new',
                mentions: [],
                attachments: [],
              }),
            ],
          )
        }
      })

      yield* loop.submit(thread, 'old', 'Interrupt')

      yield* loop.run(thread)

      expect(provider.requests).toHaveLength(2)
      expect(provider.requestAt(1).runId).not.toBe(provider.requestAt(0).runId)

      expect((yield* store.read(thread)).slice(-4)).toMatchObject([
        { _tag: 'RunCancelled' },
        { _tag: 'InputAccepted', inputId: fresh, runId: provider.requestAt(1).runId },
        { _tag: 'ResponseEnded' },
        { _tag: 'RunEnded' },
      ])
    }).pipe(Effect.provide(loopLayer(provider.layer, [], Layer.succeed(ThreadStore, guarded))))
  }))
