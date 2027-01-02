import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { savedWatches } from '@harness/agent-loop/background-waits'
import { savePost } from '@harness/agent-loop/room-posts'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, RunId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import { RoomPostId } from '@harness/contracts/room'
import {
  makeThreadAuthority,
  ThreadCatalog,
  threadCatalogLayer,
} from '@harness/thread-runtime/thread-runtime'
import { CommandSessions } from '@harness/tools/command-sessions'
import { Array as Arr, Context, Deferred, Effect, Layer, Queue } from 'effect'
import { Statement } from 'effect/sql'
import { TestClock } from 'effect/testing'

import { scriptedProvider } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { makeBackgroundCompletions } from './background-completions.ts'
import { deliveryRoom } from './room-delivery.fixture.ts'
import {
  createThread,
  pollUntil,
  reply,
  run,
  serve,
  tagged,
  threadProject,
} from './scenario.test-utils.ts'
import { storedThread } from './thread-attempt.ts'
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

const starter =
  (
    { startBackground }: CommandSessions['Service'],
    store: ThreadStore['Service'],
    workingDirectory: string,
  ) =>
  (threadId: ThreadId, completion: 'notify' | 'resume' = 'resume') => {
    const runId = RunId.make(threadId)

    return startBackground(
      { command: 'true', completion },
      { threadId, runId, toolCallId: ToolCallId.make('start'), workingDirectory },
      (background) =>
        store
          .appendBatch(threadId, [
            { _tag: 'CommandSessionOpened', sessionId: background.id, runId, background },
            { _tag: 'RunEnded', runId },
          ])
          .pipe(Effect.orDie, Effect.asVoid),
    )
  }

test('delivers an exit and follow-up once after four failed writes without delaying another thread', () =>
  run(
    Effect.gen(function* () {
      const { database, cwd, id } = yield* threadProject
      const store = Context.get(yield* Layer.build(ThreadStore.sqlite(database)), ThreadStore)

      const other = yield* createThread(database, cwd)

      const sessions = yield* CommandSessions
      const start = starter(sessions, store, cwd)
      const resumed = yield* Queue.unbounded<ThreadId>()
      const release = yield* Deferred.make<void>()
      const secondExit = yield* Deferred.make<number>()

      yield* makeBackgroundCompletions(database, sessions.background, {
        stored: (thread) => storedThread(database, thread),
        authority: yield* makeThreadAuthority,
        owned: () => false,
        withdraw: () => Effect.void,
        submit: ({ id: thread }) =>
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

test('retries a busy start with the saved input until the loop accepts it exactly once', () =>
  run(
    Effect.gen(function* () {
      const { database, cwd, id } = yield* threadProject
      const store = Context.get(yield* Layer.build(ThreadStore.sqlite(database)), ThreadStore)
      const sessions = yield* CommandSessions

      const provider = scriptedProvider([reply('Done.')])

      using db = new Database(database)

      db.run(
        "INSERT INTO background_waits (thread_id, id, run_id, name) VALUES ('gone', 1, 'r', 'w')",
      )

      const execution = yield* TestClock.withLive(serve(database, provider))

      yield* TestClock.withLive(
        pollUntil(
          Effect.sync(() => db.query('SELECT 1 FROM background_waits').all()),
          (rows) => rows.length === 0,
        ),
      )

      const tries: Array<InputId> = []
      const accepted = yield* Deferred.make<InputId>()
      const blocked = yield* Deferred.make<string>()

      yield* makeBackgroundCompletions(database, sessions.background, {
        stored: (thread) => storedThread(database, thread),
        authority: execution.authority,
        owned: () => false,
        withdraw: () => Effect.void,
        changes: makeThreadChanges(),
        submit: (request) =>
          Effect.gen(function* () {
            tries.push(request.inputId)

            const send = execution.submit(request)

            if (tries.length === 1) {
              const result = yield* execution.authority
                .withOwnership(id, () => Effect.result(send))
                .pipe(Effect.orDie)

              if (result._tag === 'Failure') {
                yield* Deferred.succeed(blocked, result.failure.reason)
              }

              return yield* Effect.fromResult(result)
            }

            const receipt = yield* send

            yield* Deferred.succeed(accepted, receipt)

            return receipt
          }),
      })

      const command = yield* starter(sessions, store, cwd)(id)

      const retry = yield* nextRetry
      const queued = (yield* store.read(id)).find((event) => event._tag === 'InputQueued')

      if (!queued) {
        throw new Error('Missing committed follow-up')
      }

      expect(yield* Deferred.await(blocked)).toBe('Busy')

      expect(tries).toEqual([queued.inputId])

      yield* TestClock.setTime(retry)

      expect(yield* Deferred.await(accepted)).toBe(queued.inputId)

      const saved = yield* TestClock.withLive(
        pollUntil(
          store.read(id),
          (events) => events.filter((event) => event._tag === 'RunEnded').length === 2,
        ),
      )

      expect(tries).toEqual([queued.inputId, queued.inputId])

      expect(saved.filter((event) => event._tag === 'CommandSessionClosed')).toMatchObject([
        { sessionId: command.id, reason: 'Exited' },
      ])

      expect(saved.filter((event) => event._tag === 'InputQueued')).toHaveLength(1)

      expect(saved.filter((event) => event._tag === 'InputAccepted')).toMatchObject([
        { inputId: queued.inputId },
      ])

      expect(provider.requests).toHaveLength(1)
    }).pipe(
      Effect.provide(CommandSessions.layerWithEnvironment({ SHELL: '/unsupported' })),
      Effect.provide(TestClock.layer()),
    ),
  ))

test('a saved wait is delivered after a run that started during its recovery', () =>
  run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject
      const store = Context.get(yield* Layer.build(ThreadStore.sqlite(database)), ThreadStore)
      const sessions = yield* CommandSessions
      const runId = RunId.make('origin')
      const released = yield* Deferred.make<void>()
      const submitted = yield* Deferred.make<InputId>()
      const authority = yield* makeThreadAuthority
      let checks = 0
      let running = false

      yield* store.appendBatch(id, [
        {
          _tag: 'CommandSessionOpened',
          runId,
          sessionId: 900_001,
          background: {
            id: 900_001,
            name: 'Deploy',
            command: 'true',
            completion: 'resume',
            status: 'running',
            startedAt: 1,
            lastLine: '',
          },
        },
        { _tag: 'RunEnded', runId },
      ])

      const completions = yield* makeBackgroundCompletions(database, sessions.background, {
        stored: (thread) => storedThread(database, thread),
        authority: {
          ...authority,
          withOwnership: (thread, use) =>
            authority
              .withOwnership(thread, use)
              .pipe(Effect.ensuring(Deferred.succeed(released, undefined))),
        },
        owned: () => {
          checks += 1

          running ||= checks === 3

          return running
        },
        withdraw: () => Effect.void,
        submit: ({ inputId }) => Deferred.succeed(submitted, inputId),
        changes: makeThreadChanges(),
      })

      yield* Deferred.await(released)

      running = false

      completions.wake(id)

      const inputId = yield* Deferred.await(submitted).pipe(Effect.timeout('5 seconds'))

      expect((yield* store.read(id)).at(-1)).toMatchObject({
        _tag: 'InputQueued',
        inputId,
        background: [{ id: 900_001 }],
      })
    }).pipe(Effect.provide(CommandSessions.layerWithEnvironment({ SHELL: '/unsupported' }))),
  ))

test('refunding a stale room wake publishes the thread without queueing another input', () =>
  run(
    Effect.gen(function* () {
      const { database, room, target, source, sql, store, allow } = yield* deliveryRoom
      const runId = RunId.make('listen')
      const settled = yield* Deferred.make<unknown>()
      const authority = yield* makeThreadAuthority
      const sessions = yield* CommandSessions
      const changes = makeThreadChanges()
      const publications: Array<ThreadId> = []

      yield* savedWatches(sql).save({
        threadId: target,
        id: 35,
        runId,
        name: 'Room: Build',
        watch: { startedAt: 0, deadline: 10_000, target: { kind: 'room', room, until: 'post' } },
      })

      yield* store.append(target, { _tag: 'RunEnded', runId })

      expect(
        (yield* savePost(sql, {
          threadId: source,
          runId,
          post: RoomPostId.make('wake'),
          text: 'Ready',
        })).met,
      ).toEqual([target])

      yield* allow(false)

      yield* makeBackgroundCompletions(database, sessions.background, {
        stored: (thread) => storedThread(database, thread),
        authority: {
          ...authority,
          withOwnership: (thread, use) =>
            authority
              .withOwnership(thread, use)
              .pipe(Effect.tap((value) => Deferred.succeed(settled, value))),
        },
        owned: () => false,
        withdraw: () => Effect.void,
        submit: () => Effect.die('A refunded wake must not start a run'),
        changes: {
          ...changes,
          publish: (id, change) => {
            changes.publish(id, change)

            if (change === 'Durable') {
              publications.push(id)
            }
          },
        },
      })

      expect(yield* Deferred.await(settled)).toBeUndefined()

      expect((yield* store.backgroundWaits(target))[0]?.watch).not.toHaveProperty('outcome')
      expect(publications).toEqual([target])
    }).pipe(
      Effect.provide(CommandSessions.layerWithEnvironment({ SHELL: '/unsupported' })),
      Effect.provide(TestClock.layer()),
    ),
  ))

test('discarding a captain watch during completion prevents its append', () =>
  run(
    Effect.gen(function* () {
      const { database, cwd } = yield* threadProject
      const catalog = Context.get(yield* Layer.build(threadCatalogLayer(database)), ThreadCatalog)
      const store = Context.get(yield* Layer.build(ThreadStore.sqlite(database)), ThreadStore)
      const sessions = yield* CommandSessions
      const inputId = InputId.make('plan')
      const runId = RunId.make('captain-run')

      const first = {
        _tag: 'InputQueued',
        inputId,
        text: 'Plan.',
        delivery: 'Interrupt',
        attachments: [],
        mentions: [],
      } as const

      yield* catalog.addProject(cwd)

      const id = yield* catalog.captain.appoint({
        cwd,
        model: 'stub',
        thinking: 'low',
        speed: 'standard',
        account: null,
        systemPrompt: '',
        replaces: undefined,
        first,
      })

      yield* store.appendBatch(id, [
        { _tag: 'InputAccepted', runId, inputId },
        { _tag: 'RunEnded', runId },
      ])

      using db = new Database(database)

      db.run(
        'INSERT INTO background_waits (thread_id, id, run_id, name, ready, watch) VALUES (?, 1, ?, ?, 1, ?)',
        [
          id,
          runId,
          'Release PR',
          JSON.stringify({
            target: {
              kind: 'pullRequest',
              owner: 'team',
              name: 'product',
              number: 1,
              until: 'merged',
              known: { head: '0123456789012345678901234567890123456789', blockers: [] },
            },
            startedAt: 0,
            deadline: 100,
            outcome: { result: 'met', output: '', finishedAt: 10 },
          }),
        ],
      )

      const changes = makeThreadChanges()
      const inbox = yield* changes.subscribeWorkspace(() => false, [id])

      const discardDuringCompletion: Statement.Transformer = (statement) =>
        Effect.sync(() => {
          const [query] = statement.compile()

          if (query.startsWith('SELECT succeeded AS answer')) {
            db.run('DELETE FROM background_waits WHERE thread_id = ? AND id = 1', [id])
          }

          return statement
        })

      yield* makeBackgroundCompletions(database, sessions.background, {
        stored: (thread) => storedThread(database, thread),
        authority: yield* makeThreadAuthority,
        owned: () => false,
        withdraw: () => Effect.void,
        submit: () => Effect.void,
        changes,
      }).pipe(Effect.provideService(Statement.CurrentTransformer, discardDuringCompletion))

      yield* inbox.take

      expect(tagged(yield* store.read(id), 'InputQueued')).toMatchObject([{ inputId }])
      expect(yield* catalog.captainWork.get(id)).toEqual([])
    }).pipe(Effect.provide(CommandSessions.layer)),
  ))
