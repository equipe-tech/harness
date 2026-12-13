import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { ThreadStore } from '@harness/agent-loop/thread-store'
import { RunId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import { ThreadCatalog, threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { CommandSessions } from '@harness/tools/command-sessions'
import { Array as Arr, Context, Deferred, Effect, Layer, Queue } from 'effect'
import { TestClock } from 'effect/testing'

import { makeBackgroundCompletions } from './background-completions.ts'
import { pollUntil, run, threadProject } from './scenario.test-utils.ts'
import { makeThreadChanges } from './thread-changes.ts'

const nextRetry = TestClock.testClockWith((clock) =>
  TestClock.withLive(
    pollUntil(
      Effect.sync(() => clock.stateUnsafe().sleeps),
      (sleeps) => sleeps.length > 0,
    ),
  ).pipe(
    Effect.map((sleeps) => {
      expect(sleeps).toHaveLength(1)

      return Arr.getUnsafe(sleeps, 0)[0]
    }),
  ),
)

test('delivers an exit and follow-up once after four failed writes without delaying another thread', () =>
  run(
    Effect.gen(function* () {
      const { database, cwd, id } = yield* threadProject
      const store = Context.get(yield* Layer.build(ThreadStore.sqlite(database)), ThreadStore)

      const other = yield* ThreadCatalog.use((catalog) =>
        catalog.create({
          cwd,
          systemPrompt: 'Fixture',
          model: 'stub',
          thinking: 'low',
          speed: 'standard',
        }),
      ).pipe(Effect.provide(threadCatalogLayer(database)))

      const sessions = yield* CommandSessions
      const resumed = yield* Queue.unbounded<ThreadId>()
      const release = yield* Deferred.make<void>()
      const secondExit = yield* Deferred.make<number>()

      yield* makeBackgroundCompletions(database, sessions.background, {
        owned: () => false,
        resume: (thread) =>
          Queue.offer(resumed, thread).pipe(
            Effect.andThen(thread === id ? Deferred.await(release) : Effect.void),
          ),
        changes: makeThreadChanges(),
      })

      sessions.background.subscribe((thread, key, command) => {
        if (thread === id && command?.completion === 'notify' && command.finishedAt !== undefined) {
          Deferred.doneUnsafe(secondExit, Effect.succeed(key))
        }
      })

      const start = (threadId: ThreadId, completion: 'notify' | 'resume' = 'resume') => {
        const runId = RunId.make(threadId)

        return sessions.startBackground(
          { command: 'true', completion },
          { threadId, runId, toolCallId: ToolCallId.make('start'), workingDirectory: cwd },
          (background) =>
            store
              .appendBatch(threadId, [
                { _tag: 'CommandSessionOpened', sessionId: background.id, runId, background },
                { _tag: 'RunEnded', runId },
              ])
              .pipe(Effect.orDie, Effect.asVoid),
        )
      }

      using db = new Database(database)

      db.run(`CREATE TRIGGER reject_follow_up BEFORE INSERT ON thread_events
        WHEN NEW.thread_id = '${id}' AND json_extract(NEW.payload, '$._tag') = 'InputQueued'
        BEGIN SELECT RAISE(ABORT, 'rejected'); END`)

      const command = yield* start(id)
      let retry = yield* nextRetry

      expect((yield* store.read(id)).map((event) => event._tag)).toEqual([
        'CommandSessionOpened',
        'RunEnded',
      ])

      expect(sessions.background.pending(id, command.id)).toBe(true)

      yield* start(other)

      expect(yield* Queue.take(resumed)).toBe(other)

      for (let attempt = 0; attempt < 3; attempt++) {
        yield* TestClock.setTime(retry)

        retry = yield* nextRetry
      }

      expect(sessions.background.pending(id, command.id)).toBe(true)

      db.run('DROP TRIGGER reject_follow_up')

      yield* TestClock.setTime(retry)

      expect(yield* Queue.take(resumed)).toBe(id)
      expect(sessions.background.pending(id, command.id)).toBe(false)

      const second = yield* start(id, 'notify')

      expect(yield* Deferred.await(secondExit)).toBe(second.id)

      expect(sessions.background.exits.get(id)?.has(second.id)).toBe(true)

      yield* Deferred.succeed(release, undefined)

      yield* TestClock.withLive(
        pollUntil(store.read(id), (events) =>
          events.some(
            (event) => event._tag === 'CommandSessionClosed' && event.sessionId === second.id,
          ),
        ),
      )

      yield* TestClock.adjust('1 minute')

      expect(yield* Queue.clear(resumed)).toEqual([])

      expect((yield* store.read(id)).slice(2)).toMatchObject([
        { _tag: 'CommandSessionClosed', sessionId: command.id, reason: 'Exited' },
        {
          _tag: 'InputQueued',
          delivery: 'FollowUp',
          continuation: true,
          background: [{ id: command.id, status: 'completed', exitCode: 0 }],
        },
        { _tag: 'CommandSessionOpened', sessionId: second.id },
        { _tag: 'RunEnded' },
        { _tag: 'CommandSessionClosed', sessionId: second.id, reason: 'Exited' },
      ])
    }).pipe(
      Effect.provide(CommandSessions.layerWithEnvironment({ SHELL: '/unsupported' })),
      Effect.provide(TestClock.layer()),
    ),
  ))
