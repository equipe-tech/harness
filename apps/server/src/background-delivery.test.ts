import { expect, test } from 'bun:test'

import { appendReplacement } from '@harness/agent-loop/message-replacement'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, RunId, ToolCallId } from '@harness/contracts/ids'
import { makeThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { CommandSessions } from '@harness/tools/command-sessions'
import { Context, Effect, Layer, Queue } from 'effect'
import { Statement } from 'effect/sql'

import { makeBackgroundCompletions } from './background-completions.ts'
import { pollUntil, run, startedInput, threadProject } from './scenario.test-utils.ts'
import { storedThread } from './thread-attempt.ts'
import { makeThreadChanges } from './thread-changes.ts'

const heldThread = Effect.gen(function* () {
  const { database, cwd, id } = yield* threadProject
  const store = Context.get(yield* Layer.build(ThreadStore.sqlite(database)), ThreadStore)
  const sessions = yield* CommandSessions
  const exits = yield* Queue.unbounded<number>()
  const resumed = yield* Queue.unbounded<string>()
  let owned = true

  const delivery = yield* makeBackgroundCompletions(database, sessions.background, {
    stored: (thread) => storedThread(database, thread),
    authority: yield* makeThreadAuthority,
    owned: () => owned,
    submit: ({ id: thread }) => Queue.offer(resumed, thread).pipe(Effect.asVoid),
    withdraw: () => Effect.void,
    changes: makeThreadChanges(),
  })

  const detach = sessions.background.subscribe((_, key, command) => {
    if (command?.finishedAt !== undefined) {
      Queue.offerUnsafe(exits, key)
    }
  })

  yield* Effect.addFinalizer(() => Effect.sync(detach))

  const start = (runId: RunId, completion: 'resume' | 'notify') =>
    sessions
      .startBackground(
        { command: 'true', completion },
        { threadId: id, runId, toolCallId: ToolCallId.make('start'), workingDirectory: cwd },
        (background) =>
          store
            .append(id, {
              _tag: 'CommandSessionOpened',
              sessionId: background.id,
              runId,
              background,
            })
            .pipe(Effect.orDie, Effect.asVoid),
      )
      .pipe(Effect.andThen(Queue.take(exits)))

  const release = () => {
    owned = false

    delivery.wake(id)
  }

  return { id, start, store, sessions, resumed, release }
})

const layer = CommandSessions.layerWithEnvironment({ SHELL: '/unsupported' })

test('a later successful run cannot authorize a cancelled or failed run’s continuation', () =>
  run(
    Effect.gen(function* () {
      const { id, start, store, release } = yield* heldThread
      const cancelled = RunId.make('cancelled')
      const failed = RunId.make('failed')
      const first = yield* start(cancelled, 'resume')

      yield* store.append(id, { _tag: 'RunCancelled', runId: cancelled })

      const second = yield* start(failed, 'resume')

      yield* store.appendBatch(id, [
        {
          _tag: 'RunEnded',
          runId: failed,
          failure: { reason: 'ThreadStoreFailed', message: 'failed' },
        },
        { _tag: 'RunEnded', runId: RunId.make('later') },
      ])

      release()

      const history = yield* pollUntil(
        store.read(id),
        (events) => events.filter((event) => event._tag === 'CommandSessionClosed').length === 2,
      )

      expect(history.slice(-2)).toMatchObject([
        { _tag: 'CommandSessionClosed', runId: cancelled, sessionId: first },
        { _tag: 'CommandSessionClosed', runId: failed, sessionId: second },
      ])

      expect(history.filter((event) => event._tag === 'InputQueued')).toEqual([])
    }).pipe(Effect.provide(layer)),
  ))

test('a command of a replaced message finishes without a follow-up', () =>
  run(
    Effect.gen(function* () {
      const { id, start, store, sessions, resumed, release } = yield* heldThread
      const inputId = InputId.make('replaced')
      const runId = RunId.make('replaced-run')

      yield* store.appendBatch(id, startedInput(inputId, runId))

      yield* start(runId, 'resume')

      yield* store.append(id, { _tag: 'RunEnded', runId })

      yield* appendReplacement(
        store,
        id,
        { inputId, latest: inputId },
        {
          _tag: 'InputQueued',
          inputId: InputId.make('edited'),
          text: 'Edited',
          delivery: 'Interrupt',
          attachments: [],
          mentions: [],
        },
      )

      yield* store.appendBatch(id, [
        { _tag: 'InputAccepted', inputId: InputId.make('edited'), runId: RunId.make('edited-run') },
        { _tag: 'RunEnded', runId: RunId.make('edited-run') },
      ])

      const before = yield* store.read(id)

      release()

      yield* pollUntil(
        Effect.sync(() => sessions.background.exits.get(id)?.size ?? 0),
        (waiting) => waiting === 0,
      )

      expect(yield* store.read(id)).toEqual(before)
      expect(yield* Queue.size(resumed)).toBe(0)
    }).pipe(Effect.provide(layer)),
  ))

test('only the exit of a resume command looks for the run that decides the continuation', () => {
  let decisions = 0

  const count: Statement.Transformer = (statement) =>
    Effect.sync(() => {
      decisions += statement.compile()[0].includes('RECURSIVE deciding') ? 1 : 0

      return statement
    })

  return run(
    Effect.gen(function* () {
      const { id, start, store, release } = yield* heldThread
      const runId = RunId.make('run')

      const closed = (exits: number) =>
        pollUntil(
          store.read(id),
          (events) => events.filter(({ _tag }) => _tag === 'CommandSessionClosed').length === exits,
        )

      yield* start(runId, 'notify')

      release()

      yield* closed(1)

      expect(decisions).toBe(0)

      yield* start(runId, 'resume')

      yield* closed(2)

      expect(decisions).toBeGreaterThan(0)
    }).pipe(Effect.provideService(Statement.CurrentTransformer, count), Effect.provide(layer)),
  )
})

test('delivers an awaited exit even after twenty newer results evict its log', () =>
  run(
    Effect.gen(function* () {
      const { id, start, store, sessions, resumed, release } = yield* heldThread
      const runId = RunId.make('busy')
      const first = yield* start(runId, 'resume')
      const read = yield* start(runId, 'resume')

      sessions.background.acknowledge(id, read)

      yield* Effect.repeat(start(runId, 'notify'), { times: 19 })

      yield* store.append(id, { _tag: 'RunEnded', runId })

      expect(sessions.background.list(id)).toHaveLength(20)
      expect(sessions.background.log(id, first)).toBeUndefined()
      expect((yield* sessions.sessionIds(id)).has(first)).toBe(true)
      expect(sessions.background.pending(id, read)).toBe(false)

      release()

      expect(yield* Queue.take(resumed)).toBe(id)

      const history = yield* store.read(id)
      const exits = history.filter((event) => event._tag === 'CommandSessionClosed')

      expect(exits).toHaveLength(22)

      expect(exits[0]).toMatchObject({
        sessionId: first,
        reason: 'Exited',
        background: { status: 'completed', exitCode: 0 },
      })

      expect(history.filter((event) => event._tag === 'InputQueued')).toMatchObject([
        { background: [{ id: first, status: 'completed', exitCode: 0 }] },
      ])

      expect((yield* sessions.sessionIds(id)).has(first)).toBe(false)
    }).pipe(Effect.provide(layer)),
  ))

test('a failed latest run blocks a successful origin from resuming', () =>
  run(
    Effect.gen(function* () {
      const { id, start, store, release } = yield* heldThread
      const runId = RunId.make('success')
      const key = yield* start(runId, 'resume')

      yield* store.appendBatch(id, [
        { _tag: 'RunEnded', runId },
        {
          _tag: 'RunEnded',
          runId: RunId.make('later'),
          failure: { reason: 'ThreadStoreFailed', message: 'failed' },
        },
      ])

      release()

      const history = yield* pollUntil(store.read(id), (events) =>
        events.some((event) => event._tag === 'CommandSessionClosed'),
      )

      expect(history.slice(3)).toMatchObject([
        { _tag: 'CommandSessionClosed', sessionId: key, runId, reason: 'Exited' },
      ])
    }).pipe(Effect.provide(layer)),
  ))

test('saves a waiting exit once and queues only its follow-up when the run succeeds', () =>
  run(
    Effect.gen(function* () {
      const { id, start, store, resumed, release } = yield* heldThread
      const runId = RunId.make('waiting')
      const key = yield* start(runId, 'resume')

      yield* store.append(id, { _tag: 'InputAccepted', inputId: InputId.make('request'), runId })

      release()

      const waiting = yield* pollUntil(store.read(id), (events) =>
        events.some((event) => event._tag === 'CommandSessionClosed'),
      )

      expect(waiting.slice(2)).toMatchObject([
        { _tag: 'CommandSessionClosed', sessionId: key, reason: 'Exited' },
      ])

      yield* store.append(id, { _tag: 'RunEnded', runId })

      release()

      expect(yield* Queue.take(resumed)).toBe(id)

      expect((yield* store.read(id)).slice(3)).toMatchObject([
        { _tag: 'RunEnded' },
        { _tag: 'InputQueued', background: [{ id: key, status: 'completed', exitCode: 0 }] },
      ])
    }).pipe(Effect.provide(layer)),
  ))
