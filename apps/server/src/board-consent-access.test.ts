import { expect, test } from 'bun:test'

import { residentDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { commitThreadInput } from '@harness/agent-loop/thread-input'
import { Effect, Queue, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import { responseEnded, toolCall } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import {
  answer,
  approved,
  ask,
  grouped,
  pendingQuestion,
  proposal,
  rejected,
  repeat,
} from './board-consent.fixture.ts'
import { released } from './room-delivery.fixture.ts'
import { reply, run, tagged } from './scenario.test-utils.ts'
import { planningServer } from './team-board.fixture.ts'
import { makeThreadChanges } from './thread-changes.ts'
import { runsEnded } from './thread-requests.fixture.ts'
import { makeThreadWatchReads, watchThread } from './thread-watch.ts'
import { makeTimelineBases } from './timeline-bases.ts'
import { localWorkspace, WorkspaceReader } from './workspace.ts'

test('turning collaboration off preserves the pending proposal until a fresh submission after reenable', () =>
  run(
    Effect.gen(function* () {
      const room = yield* grouped
      const { source, sql } = room
      const server = yield* planningServer(room, [proposal, repeat, reply('Ready.')])
      const { pending } = yield* ask(server, room)
      const request = answer(source, pending, approved)
      const history = yield* server.store.read(source)

      expect(pending.team).toBe('Confirm')

      yield* room.allow(false)

      yield* server.rooms.refresh

      expect(yield* pendingQuestion(room, server)).toEqual({ ...pending, team: 'DismissOnly' })
      expect(yield* rejected(server, request)).toBe('Unavailable')
      expect(yield* rejected(server, request)).toBe('Unavailable')

      yield* released(server, source)

      expect(yield* server.store.read(source)).toEqual(history)
      expect(server.provider.requests).toHaveLength(1)
      expect(yield* sql`SELECT id FROM board_objectives`).toEqual([])

      yield* room.allow(true)

      yield* server.rooms.refresh

      expect(yield* pendingQuestion(room, server)).toEqual(pending)
      expect(server.provider.requests).toHaveLength(1)
      expect(yield* server.execution.submit(request)).toBe(request.inputId)

      const ended = yield* runsEnded(server, source, 1)

      expect(tagged(ended, 'QuestionAnswered')).toMatchObject([{ reply: approved }])
      expect(yield* sql`SELECT revision FROM board_objectives`.values).toEqual([[1]])

      yield* room.allow(false)

      expect(yield* server.execution.submit(request)).toBe(request.inputId)
      expect(yield* server.store.read(source)).toEqual(ended)
      expect(server.provider.requests).toHaveLength(3)
    }),
  ))

test('an explicit dismissal with collaboration off closes once and stays closed after reenable', () =>
  run(
    Effect.gen(function* () {
      const room = yield* grouped
      const { source, sql } = room
      const server = yield* planningServer(room, [proposal])
      const { pending } = yield* ask(server, room)

      yield* room.allow(false)

      const dismissal = answer(source, pending, { _tag: 'Dismissed' })

      yield* server.execution.submit(dismissal)

      yield* released(server, source)

      const history = yield* server.store.read(source)

      expect(tagged(history, 'RunCancelled')).toMatchObject([{ runId: pending.runId }])
      expect(tagged(history, 'QuestionAnswered')).toMatchObject([{ reply: { _tag: 'Dismissed' } }])

      yield* room.allow(true)

      expect(yield* server.execution.submit(dismissal)).toBe(dismissal.inputId)
      expect(yield* rejected(server, answer(source, pending, approved))).toBe('InvalidInput')
      expect(yield* server.store.read(source)).toEqual(history)
      expect(server.provider.requests).toHaveLength(1)
      expect(yield* sql`SELECT id FROM board_objectives`).toEqual([])
    }),
  ))

test('turning off collaboration between consent admission and append refuses the whole batch', () =>
  run(
    Effect.gen(function* () {
      const room = yield* grouped
      const { database, source } = room

      yield* Effect.gen(function* () {
        const server = yield* planningServer(room, [proposal])
        const { pending } = yield* ask(server, room)
        const request = answer(source, pending, approved)
        const before = yield* server.store.read(source)

        const allowed: typeof server.coordination.allowed = (thread, runId) =>
          server.coordination.allowed(thread, runId).pipe(
            Effect.tap((access) => {
              expect(access).toBe('Room')

              return room.allow(false)
            }),
          )

        const commit = commitThreadInput(
          server.store,
          source,
          {
            ...request,
            delivery: 'Interrupt',
            account: undefined,
            attachmentIds: [],
            mentions: [],
          },
          false,
          undefined,
          allowed,
        )

        expect(yield* Effect.flip(commit)).toMatchObject({
          _tag: 'AnswerRejected',
          reason: 'TeamPlanningUnavailable',
        })

        expect(yield* server.store.read(source)).toEqual(before)
        expect(yield* pendingQuestion(room, server)).toEqual({ ...pending, team: 'DismissOnly' })
      }).pipe(Effect.provide(residentDatabaseWorkers(database)), Effect.scoped)
    }),
  ))

test('disabling collaboration leaves ordinary questions answerable', () =>
  run(
    Effect.gen(function* () {
      const room = yield* grouped
      const { source } = room

      const server = yield* planningServer(room, [
        () =>
          Stream.make(
            toolCall('ask', 'file', { questions: [{ question: 'Which file?' }] }),
            responseEnded('ToolUse'),
          ),
        reply('Done.'),
      ])

      const { pending } = yield* ask(server, room)

      yield* room.allow(false)

      expect(pending.team).toBeUndefined()
      expect(yield* pendingQuestion(room, server)).toEqual(pending)

      const request = answer(source, pending, {
        _tag: 'Answered',
        answers: [{ choices: [], text: 'README.md' }],
      })

      yield* server.execution.submit(request)

      const history = yield* runsEnded(server, source, 1)

      expect(tagged(history, 'QuestionAnswered')).toMatchObject([{ reply: request.answer.reply }])
      expect(server.provider.requests).toHaveLength(2)
    }),
  ))

test('a watched team proposal switches both ways at the same sequence without refreshing an ordinary thread', () =>
  run(
    Effect.gen(function* () {
      const room = yield* grouped
      const { database, source, target } = room
      const server = yield* planningServer(room, [proposal])
      const { pending } = yield* ask(server, room)

      yield* Effect.gen(function* () {
        const workspace = yield* WorkspaceReader
        const changes = makeThreadChanges()
        const idleChecks = yield* Queue.unbounded<void>()
        const details: Array<string> = []

        const watches = yield* makeThreadWatchReads({
          ...workspace,
          revision: (id) =>
            workspace
              .revision(id)
              .pipe(
                Effect.tap(() =>
                  id === target ? Queue.offer(idleChecks, undefined) : Effect.void,
                ),
              ),
          readThread: (id) =>
            workspace.readThread(id).pipe(Effect.tap(() => Effect.sync(() => details.push(id)))),
        })

        const watch = (id: typeof source) =>
          watchThread(watches, { changes, tail: () => undefined }, id, {
            metadata: true,
            patches: makeTimelineBases(),
          })

        const pull = yield* Stream.toPull(watch(source))
        const [first] = yield* pull

        expect(first).toMatchObject({
          _tag: 'Detail',
          thread: { id: source, pendingQuestion: pending },
        })

        const { sequence } = yield* Effect.fromNullishOr(
          first._tag === 'Detail' ? first.thread : undefined,
        )

        const ordinary = yield* Stream.toPull(watch(target))

        expect(yield* ordinary).toMatchObject([{ _tag: 'Detail', thread: { id: target } }])

        yield* Queue.take(idleChecks)

        yield* Effect.forkScoped(ordinary, { startImmediately: true })

        const toggle = Effect.fnUntraced(function* (enabled: boolean) {
          yield* room.allow(enabled)

          yield* TestClock.adjust('2 seconds')

          yield* Queue.take(idleChecks)

          return yield* pull
        })

        expect(yield* toggle(false)).toMatchObject([
          {
            _tag: 'Patch',
            from: sequence,
            thread: { id: source, sequence, pendingQuestion: { ...pending, team: 'DismissOnly' } },
            timeline: [],
          },
        ])

        expect(yield* toggle(true)).toMatchObject([
          {
            _tag: 'Patch',
            from: sequence,
            thread: { id: source, sequence, pendingQuestion: pending },
            timeline: [],
          },
        ])

        changes.publish(target, 'Interactive')

        yield* Queue.take(idleChecks)

        expect(details).toEqual([source, target, source, source])
      }).pipe(
        Effect.provide(localWorkspace(database, server.authority, undefined, undefined, true)),
        Effect.provide(residentDatabaseWorkers(database)),
        Effect.provide(TestClock.layer()),
        Effect.scoped,
      )
    }),
  ))
