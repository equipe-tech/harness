import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { threadDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, ResponseId, RunId, ToolCallId } from '@harness/contracts/ids'
import { makeThreadLifecycle } from '@harness/thread-runtime/thread-lifecycle'
import { makeThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, Layer } from 'effect'
import { Statement } from 'effect/sql'
import { TestClock } from 'effect/testing'

import { wakeInterrupted } from './interrupted-snoozes.ts'
import { run, threadProject } from './scenario.test-utils.ts'
import { localWorkspace, WorkspaceReader } from './workspace.ts'

const runId = RunId.make('run')
const accepted = { _tag: 'InputAccepted', inputId: InputId.make('input'), runId } as const
const progress = { _tag: 'ProviderAccountChanged', runId } as const
const snooze = { _tag: 'Snooze', until: null, wakeOnResult: false } as const

test('an indefinite snooze ends when the run stops without an event', () =>
  run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject
      const authority = yield* makeThreadAuthority
      const { change } = makeThreadLifecycle(database, authority)

      yield* Effect.gen(function* () {
        const store = yield* ThreadStore
        const reader = yield* WorkspaceReader

        const hidden = yield* authority.withOwnership(id, (owner) =>
          owner.trackRun(
            Effect.gen(function* () {
              yield* store.append(id, accepted)

              const saved = yield* change({ id, sequence: 1, revision: null, change: snooze })

              yield* store.append(id, progress)

              expect(yield* wakeInterrupted(database, authority)).toEqual([])

              expect((yield* reader.readWorkspace()).threads).toMatchObject([
                { id, status: 'Running', lifecycle: saved },
              ])

              return saved
            }),
          ),
        )

        expect(yield* wakeInterrupted(database, authority)).toEqual([id])

        const { threads } = yield* reader.readWorkspace()

        expect(threads).toMatchObject([
          {
            id,
            lifecycle: { state: 'Active' },
            lifecycleSequence: 2,
            status: 'Failed',
            unseenFailure: true,
            alert: { kind: 'Failed', reason: 'RunInterrupted', sequence: 1 },
          },
        ])

        expect(threads[0]?.lifecycle?.revision).not.toBe(hidden.revision)
        expect(yield* wakeInterrupted(database, authority)).toEqual([])
      }).pipe(
        Effect.provide(localWorkspace(database, authority)),
        Effect.provide(ThreadStore.sqlite(database)),
        Effect.provide(threadDatabaseWorkers(database)),
      )
    }),
  ))

test('a parked wait and a previously paused quota stay snoozed despite later progress', () =>
  run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject
      const authority = yield* makeThreadAuthority
      const { change } = makeThreadLifecycle(database, authority)
      const toolCallId = ToolCallId.make('wait')

      const reader = yield* WorkspaceReader.pipe(
        Effect.provide(localWorkspace(database, authority)),
      )

      yield* ThreadStore.use((store) =>
        Effect.gen(function* () {
          yield* store.appendBatch(id, [
            accepted,
            {
              _tag: 'ItemCompleted',
              runId,
              responseId: ResponseId.make('reply'),
              item: {
                _tag: 'ToolCall',
                name: 'wait_thread',
                arguments: { request: 'review' },
                toolCallId,
              },
            },
            { _tag: 'ToolCallStarted', runId, toolCallId },
          ])

          yield* change({ id, sequence: 3, revision: null, change: snooze })

          expect(yield* wakeInterrupted(database, authority)).toEqual([])

          yield* store.append(id, {
            _tag: 'RunPaused',
            runId,
            reason: 'UsageLimitReached',
            message: 'Quota',
          })

          const current = yield* reader.GetThread({ id })

          yield* TestClock.setTime(100)

          const paused = yield* change({
            id,
            sequence: 4,
            revision: current.lifecycle?.revision ?? null,
            change: snooze,
          })

          yield* TestClock.setTime(200)

          yield* store.append(id, progress)

          expect(yield* wakeInterrupted(database, authority)).toEqual([])
          expect((yield* reader.GetThread({ id })).lifecycle).toEqual(paused)
        }),
      ).pipe(Effect.provide(ThreadStore.sqlite(database)))
    }).pipe(Effect.provide(TestClock.layer())),
  ))

test('only a recorded failure newer than the snooze surfaces after a missed trigger', () =>
  run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject
      const authority = yield* makeThreadAuthority

      yield* TestClock.setTime(50)

      yield* ThreadStore.use((store) =>
        store.appendBatch(id, [
          accepted,
          { _tag: 'RunEnded', runId, failure: { reason: 'ProviderFailed', message: 'Failed' } },
        ]),
      ).pipe(Effect.provide(ThreadStore.sqlite(database)))

      yield* TestClock.setTime(100)

      yield* makeThreadLifecycle(database, authority).change({
        id,
        sequence: 2,
        revision: null,
        change: snooze,
      })

      expect(yield* wakeInterrupted(database, authority)).toEqual([])

      using db = new Database(database)

      db.run('UPDATE thread_events SET recorded_at = 150 WHERE sequence = 2')

      yield* TestClock.setTime(200)

      expect(yield* wakeInterrupted(database, authority)).toEqual([id])
    }).pipe(Effect.provide(TestClock.layer())),
  ))

test('a newer snooze wins between the interrupted status read and wake', () =>
  run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject
      const authority = yield* makeThreadAuthority
      const store = Context.get(yield* Layer.build(ThreadStore.sqlite(database)), ThreadStore)
      let reads = 0
      let compared = false

      yield* store.append(id, accepted)

      yield* makeThreadLifecycle(database, authority).change({
        id,
        sequence: 1,
        revision: null,
        change: snooze,
      })

      yield* authority.withOwnership(id, (owner) => owner.trackRun(store.append(id, progress)))

      const reschedule: Statement.Transformer = (statement) => {
        const [text] = statement.compile()

        compared ||= reads >= 2 && text.includes('SELECT coordinator, archived_at')

        if (text.trimStart().startsWith('SELECT 1 FROM thread_events') && ++reads === 2) {
          using db = new Database(database)

          db.run(`UPDATE threads SET lifecycle = json_set(lifecycle, '$.revision', 'later')`)
        }

        return Effect.succeed(statement)
      }

      const changed = yield* wakeInterrupted(database, authority).pipe(
        Effect.provideService(Statement.CurrentTransformer, reschedule),
      )

      const reader = yield* WorkspaceReader.pipe(
        Effect.provide(localWorkspace(database, authority)),
      )

      expect(compared).toBe(true)
      expect(changed).toEqual([])

      expect((yield* reader.GetThread({ id })).lifecycle).toMatchObject({
        state: 'Snoozed',
        revision: 'later',
      })
    }),
  ))

const interruptedSnooze = Effect.gen(function* () {
  const { database, id } = yield* threadProject
  const authority = yield* makeThreadAuthority
  const store = Context.get(yield* Layer.build(ThreadStore.sqlite(database)), ThreadStore)

  yield* store.append(id, accepted)

  yield* authority.withOwnership(id, (owner) =>
    owner.trackRun(
      makeThreadLifecycle(database, authority).change({
        id,
        sequence: 1,
        revision: null,
        change: snooze,
      }),
    ),
  )

  return { database, id, store, authority }
})

test('snoozing an interrupted thread holds until its run continues and stops again', () =>
  run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject
      const authority = yield* makeThreadAuthority
      const store = Context.get(yield* Layer.build(ThreadStore.sqlite(database)), ThreadStore)

      const reader = yield* WorkspaceReader.pipe(
        Effect.provide(localWorkspace(database, authority)),
      )

      yield* store.append(id, accepted)

      const saved = yield* makeThreadLifecycle(database, authority).change({
        id,
        sequence: 1,
        revision: null,
        change: snooze,
      })

      expect(yield* wakeInterrupted(database, authority)).toEqual([])

      yield* store.append(id, {
        _tag: 'ThreadRequestClosed',
        request: InputId.make('review'),
        status: 'completed',
      })

      expect(yield* wakeInterrupted(database, authority)).toEqual([])
      expect((yield* reader.GetThread({ id })).lifecycle).toEqual(saved)

      yield* authority.withOwnership(id, (owner) => owner.trackRun(store.append(id, progress)))

      expect(yield* wakeInterrupted(database, authority)).toEqual([id])
      expect((yield* reader.GetThread({ id })).lifecycle).toMatchObject({ state: 'Active' })
    }),
  ))

test('a snooze holds while a continuation owns the thread before its run becomes live', () =>
  run(
    Effect.gen(function* () {
      const { database, id, authority } = yield* interruptedSnooze

      expect(
        yield* authority.withOwnership(id, () => wakeInterrupted(database, authority)),
      ).toEqual([])

      expect(yield* wakeInterrupted(database, authority)).toEqual([id])
    }),
  ))

test('a run that continued and parked before the wake stays snoozed', () =>
  run(
    Effect.gen(function* () {
      const { database, id, store, authority } = yield* interruptedSnooze
      const toolCallId = ToolCallId.make('later-wait')
      let reads = 0

      const parked = store.appendBatch(id, [
        {
          _tag: 'ItemCompleted',
          runId,
          responseId: ResponseId.make('continued'),
          item: {
            _tag: 'ToolCall',
            name: 'wait_thread',
            arguments: { request: 'review' },
            toolCallId,
          },
        },
        { _tag: 'ToolCallStarted', runId, toolCallId },
      ])

      const resume: Statement.Transformer = (statement) =>
        statement.compile()[0].includes("'thread_events_lifecycle'") && ++reads === 2
          ? parked.pipe(Effect.orDie, Effect.as(statement))
          : Effect.succeed(statement)

      expect(
        yield* wakeInterrupted(database, authority).pipe(
          Effect.provideService(Statement.CurrentTransformer, resume),
        ),
      ).toEqual([])

      expect(reads).toBe(2)
      expect(yield* wakeInterrupted(database, authority)).toEqual([])
    }),
  ))
