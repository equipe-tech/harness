import { expect, test } from 'bun:test'

import { BoardReceipt, BoardSnapshot } from '@harness/contracts/board'
import { InputId } from '@harness/contracts/ids'
import { Deferred, Effect, Schema, Stream } from 'effect'

import {
  hold,
  responseEnded,
  toolCall,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { reply, resultOf, run, tagged, threadProject } from './scenario.test-utils.ts'
import { goal, privateReference, planningServer } from './team-board.fixture.ts'
import { completed, names, runsEnded } from './thread-requests.fixture.ts'
import type { Turn } from './thread-requests.fixture.ts'

const turn =
  (name: string, call: string, args: Schema.Json = {}): Turn =>
  () =>
    Stream.make(toolCall(name, call, args), responseEnded('ToolUse'))

const open = turn('open_team', 'open', goal)
const receipt = Schema.decodeUnknownSync(Schema.fromJsonString(BoardReceipt))
const snapshot = Schema.decodeUnknownSync(Schema.fromJsonString(BoardSnapshot))

const reproduce = {
  _tag: 'Create',
  title: 'Reproduce failure',
  expected: 'A failing import fixture',
  needs: [],
}

const fix: Turn = (request) => {
  const outcome = resultOf(request, 'first')?.outcome
  const task = outcome?._tag === 'Completed' ? receipt(outcome.content).task : undefined

  return turn('plan_board', 'second', {
    revision: 2,
    action: {
      _tag: 'Create',
      title: 'Repair import',
      expected: 'Green build',
      needs: [task ?? 'missing'],
    },
  })(request)
}

const text = `Have a team reproduce the import failure, fix it, review it and tell me what passed. Private reference: ${privateReference}.`

const link: Turn = (request) => {
  const first = receipt(completed(request, 'first'))
  const second = receipt(completed(request, 'second'))

  return turn('plan_board', 'link', {
    revision: 3,
    action: { _tag: 'Link', task: second.task ?? 'missing', needs: [first.task ?? 'missing'] },
  })(request)
}

test('resuming the original run reads the linked plan without duplicating either task', () =>
  run(
    Effect.gen(function* () {
      const fixture = yield* threadProject
      const { id } = fixture
      const ready = yield* Deferred.make<void>()

      const turns = [
        open,
        turn('plan_board', 'first', { revision: 1, action: reproduce }),
        turn('plan_board', 'second', { revision: 2, action: { ...reproduce, title: 'Fix' } }),
        link,
        () => hold(ready),
      ]

      const last = yield* Effect.gen(function* () {
        const server = yield* planningServer(fixture, turns)

        yield* server.execution.submit({ id, inputId: InputId.make('plan'), text })

        yield* Deferred.await(ready)

        return server.provider.requestAt(4)
      }).pipe(Effect.scoped)

      const first = receipt(completed(last, 'first'))
      const second = receipt(completed(last, 'second'))
      const linked = receipt(completed(last, 'link'))

      const server = yield* planningServer(fixture, [
        turn('board', 'restored'),
        reply('Recovered.'),
      ])

      const { provider: resumed } = server

      yield* server.execution.follow({ id, after: 0, resume: true }).pipe(Stream.runDrain)

      expect(linked).toEqual({ ...second, revision: 4 })
      expect(resumed.requestAt(0).runId).toBe(last.runId)

      expect(snapshot(completed(resumed.requestAt(1), 'restored'))).toMatchObject({
        objective: linked.objective,
        revision: 4,
        ready: [first.task],
        tasks: [
          { id: first.task, needs: [] },
          { id: second.task, needs: [first.task] },
        ],
      })
    }),
  ))

test('the original DM plans dependent work and posts only the shared brief without starting peers', () =>
  run(
    Effect.gen(function* () {
      const fixture = yield* threadProject
      const { id, cwd } = fixture

      const turns = [
        open,
        turn('plan_board', 'first', { revision: 1, action: reproduce }),
        fix,
        turn('plan_board', 'stale', { revision: 2, action: reproduce }),
        turn('open_team', 'retry', goal),
        turn('board', 'read'),
        turn('post_room', 'post', { text: 'Import reproduction is ready to take.' }),
        reply('Planned.'),
      ]

      const server = yield* planningServer(fixture, turns)
      const { provider } = server

      const inputId = InputId.make('plan')

      yield* server.execution.submit({ id, inputId, text })

      const history = yield* runsEnded(server, id, 1)

      expect(names(provider.requestAt(0))).toContain('open_team')
      expect(names(provider.requestAt(0))).not.toContain('board')
      expect(names(provider.requestAt(1))).toContain('plan_board')
      expect(tagged(history, 'InputQueued')).toMatchObject([{ inputId, text }])
      expect(tagged(history, 'QuestionAsked')).toEqual([])
      expect(tagged(history, 'ThreadRequested')).toEqual([])
      expect(tagged(history, 'TaskDelegated')).toEqual([])

      const last = provider.requestAt(7)
      const opened = receipt(completed(last, 'open'))
      const first = receipt(completed(last, 'first'))
      const second = receipt(completed(last, 'second'))
      const board = snapshot(completed(last, 'read'))

      expect(opened).toMatchObject({ revision: 1 })
      expect(first).toMatchObject({ revision: 2 })
      expect(second).toMatchObject({ revision: 3 })
      expect(receipt(completed(last, 'retry'))).toEqual(opened)
      expect(resultOf(last, 'stale')?.outcome).toMatchObject({ _tag: 'Failed' })

      expect(board).toMatchObject({
        ...goal,
        origin: id,
        objective: opened.objective,
        revision: 3,
        ready: [first.task],
        tasks: [
          { id: first.task, title: 'Reproduce failure', author: id, needs: [] },
          { id: second.task, title: 'Repair import', author: id, needs: [first.task] },
        ],
      })

      const channel = yield* Effect.fromNullishOr(server.rooms.summaries[0])
      const page = yield* server.rooms.read({ ...channel, limit: 10 })

      expect(channel.project).toBe(cwd)

      expect(page.posts).toMatchObject([
        { text: 'Import reproduction is ready to take.', author: { _tag: 'Thread', thread: id } },
      ])

      expect(JSON.stringify([board, page])).not.toContain(privateReference)
    }),
  ))

test('an unconfigured server does not advertise or run a forged formation call', () =>
  run(
    Effect.gen(function* () {
      const fixture = yield* threadProject
      const { id } = fixture
      const server = yield* planningServer(fixture, [open, reply('Not available.')], false)
      const { provider } = server

      yield* server.execution.submit({ id, inputId: InputId.make('plan'), text })

      yield* runsEnded(server, id, 1)

      expect(names(provider.requestAt(0))).not.toContain('open_team')
      expect(resultOf(provider.requestAt(1), 'open')?.outcome).toMatchObject({ _tag: 'Failed' })
      expect(server.rooms.summaries).toEqual([])
    }),
  ))

test('a later private run in the same thread cannot borrow the previous Board binding', () =>
  run(
    Effect.gen(function* () {
      const fixture = yield* threadProject
      const { id } = fixture
      const turns = [open, reply('Planned.'), turn('board', 'borrow'), reply('Private.')]
      const server = yield* planningServer(fixture, turns)
      const { provider } = server

      yield* server.execution.submit({ id, inputId: InputId.make('plan'), text })

      yield* runsEnded(server, id, 1)

      yield* server.execution.submit({
        id,
        inputId: InputId.make('private'),
        text: 'Another question.',
      })

      yield* runsEnded(server, id, 2)

      expect(names(provider.requestAt(1))).toContain('board')
      expect(names(provider.requestAt(2))).toContain('post_room')
      expect(names(provider.requestAt(2))).not.toContain('plan_board')
      expect(resultOf(provider.requestAt(3), 'borrow')?.outcome).toMatchObject({ _tag: 'Failed' })
    }),
  ))

test('a private interruption removes planning tools without disabling ordinary Room access', () =>
  run(
    Effect.gen(function* () {
      const fixture = yield* threadProject
      const { id } = fixture
      const streaming = yield* Deferred.make<void>()

      const server = yield* planningServer(fixture, [
        open,
        () => hold(streaming),
        turn('plan_board', 'late', { revision: 1, action: reproduce }),
        reply('Noted.'),
      ])

      yield* server.execution.submit({ id, inputId: InputId.make('plan'), text })

      yield* Deferred.await(streaming)

      yield* server.execution.submit({
        id,
        inputId: InputId.make('steer'),
        text: 'Keep this private.',
      })

      const history = yield* runsEnded(server, id, 1)
      const { provider } = server
      const interrupted = provider.requestAt(2)

      expect(tagged(history, 'InputAccepted')).toHaveLength(2)
      expect(interrupted.runId).toBe(provider.requestAt(1).runId)
      expect(names(provider.requestAt(1))).toContain('plan_board')
      expect(names(interrupted)).toContain('post_room')
      expect(names(interrupted)).toContain('message_thread')
      expect(resultOf(provider.requestAt(3), 'late')?.outcome).toMatchObject({ _tag: 'Failed' })
      expect(names(interrupted)).not.toContain('plan_board')
      expect(names(interrupted)).not.toContain('board')
      expect(names(interrupted)).not.toContain('open_team')
    }),
  ))
