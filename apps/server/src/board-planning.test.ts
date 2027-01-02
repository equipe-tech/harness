import { expect, test } from 'bun:test'

import { BoardPage, BoardReceipt, BoardSnapshot } from '@harness/contracts/board'
import type { BoardDraft } from '@harness/contracts/board'
import { InputId } from '@harness/contracts/ids'
import { Deferred, Effect, Fiber, Option, Schema, Stream } from 'effect'
import { Statement } from 'effect/sql'

import {
  hold,
  responseEnded,
  toolCall,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { reply, resultOf, run, tagged, threadProject } from './scenario.test-utils.ts'
import { privateReference, planningServer } from './team-board.fixture.ts'
import { completed, names, runsEnded } from './thread-requests.fixture.ts'
import type { Turn } from './thread-requests.fixture.ts'

const turn =
  (name: string, call: string, args: Schema.Json = {}): Turn =>
  () =>
    Stream.make(toolCall(name, call, args), responseEnded('ToolUse'))

const open = turn('open_team', 'open', {})
const receipt = Schema.decodeUnknownSync(Schema.fromJsonString(BoardReceipt))

const snapshot = Schema.decodeUnknownSync(Schema.fromJsonString(BoardSnapshot), {
  onExcessProperty: 'error',
})

const create = (fields: Partial<BoardDraft> = {}) => ({
  action: {
    _tag: 'Create',
    tasks: [
      {
        title: 'Reproduce failure',
        expected: 'A failing import fixture',
        needs: [],
        ...fields,
      },
    ],
  },
})

const fix: Turn = (request) => {
  const outcome = resultOf(request, 'first')?.outcome
  const task = outcome?._tag === 'Completed' ? receipt(outcome.content).created?.[0] : undefined

  return turn('plan_board', 'second', {
    action: {
      _tag: 'Create',
      tasks: [{ title: 'Repair import', expected: 'Green build', needs: [task ?? 'missing'] }],
    },
  })(request)
}

const staleEdit: Turn = (request) =>
  turn('plan_board', 'stale', {
    action: {
      _tag: 'Edit',
      task: receipt(completed(request, 'first')).created?.[0] ?? 'missing',
      version: 0,
      title: 'Overwritten',
      reason: 'Read before the task existed in this form',
    },
  })(request)

const text = `Have a team reproduce the import failure, fix it, review it and tell me what passed. Private reference: ${privateReference}.`

test('formation returns its committed receipt while a stale Room refresh holds the permit', () =>
  run(
    Effect.gen(function* () {
      const fixture = yield* threadProject
      const { id, cwd } = fixture

      const { execution, provider, rooms } = yield* planningServer(fixture, [
        open,
        reply('Planned.'),
      ])

      const held = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()

      const stale: Statement.Transformer = (statement, sql) =>
        statement.compile()[0].includes('SELECT project, group_id')
          ? Deferred.succeed(held, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.as(sql`SELECT project, group_id AS "group" FROM rooms WHERE 0`),
            )
          : Effect.succeed(statement)

      const prior = yield* rooms.refresh.pipe(
        Effect.provideService(Statement.CurrentTransformer, stale),
        Effect.forkChild,
      )

      yield* Deferred.await(held)

      yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))

      yield* execution.submit({ id, inputId: InputId.make('plan'), text })

      yield* execution.follow({ id, after: 0, resume: false }).pipe(Stream.runDrain)

      expect(receipt(completed(provider.requestAt(1), 'open'))).toMatchObject({ revision: 1 })
      expect(rooms.summaries).toEqual([])

      const workspace = yield* execution.changes.subscribeWorkspace(() => false, [])

      yield* Deferred.succeed(release, undefined)

      yield* Fiber.join(prior)

      yield* workspace.take

      expect(rooms.summaries).toMatchObject([{ project: cwd }])
    }),
  ))

const page = (content: Schema.Json) => {
  const json = Schema.decodeUnknownSync(Schema.String)(content)

  expect(Buffer.byteLength(json)).toBeLessThanOrEqual(51_200)

  return Schema.decodeUnknownSync(Schema.fromJsonString(BoardPage))(json)
}

const continuation = Schema.decodeUnknownOption(Schema.fromJsonString(BoardPage))

const continueRead =
  (call: string): Turn =>
  (request) => {
    const cursor = Option.getOrUndefined(continuation(completed(request, 'first-page')))?.next

    return turn('board', call, { cursor: cursor ?? null })(request)
  }

test('the model reads every task in byte-bounded JSON pages and cannot mix revisions', () =>
  run(
    Effect.gen(function* () {
      const fixture = yield* threadProject
      const { id } = fixture
      const expected = '漢"'.repeat(965)
      const titles = Array.from({ length: 11 }, (_, i) => `Check ${i + 1}`)

      const calls = titles.map((title) =>
        toolCall('plan_board', title, create({ title, expected })),
      )

      const server = yield* planningServer(fixture, [
        open,
        () => Stream.make(...calls, responseEnded('ToolUse')),
        turn('board', 'first-page'),
        continueRead('second-page'),
        turn('board', 'invalid-page', { cursor: { revision: 12, offset: 11 } }),
        turn('plan_board', 'edit', create()),
        continueRead('stale-page'),
        reply('Done.'),
      ])

      yield* server.execution.submit({ id, inputId: InputId.make('plan'), text })

      yield* server.execution.follow({ id, after: 0, resume: false }).pipe(Stream.runDrain)

      const last = server.provider.requestAt(7)
      const first = page(completed(last, 'first-page'))
      const second = page(completed(last, 'second-page'))

      expect(first.next).toEqual({ revision: 12, offset: first.tasks.length })
      expect(second).not.toHaveProperty('next')
      expect([...first.tasks, ...second.tasks].map(({ title }) => title)).toEqual(titles)

      for (const part of [first, second]) {
        expect(part.revision).toBe(12)
        expect(part.ready).toEqual(part.tasks.map((task) => task.id))
        expect(part.tasks.every((task) => task.expected === expected)).toBe(true)
      }

      expect(resultOf(last, 'invalid-page')?.outcome).toMatchObject({ _tag: 'Failed' })
      expect(receipt(completed(last, 'edit'))).toMatchObject({ revision: 13 })
      expect(resultOf(last, 'stale-page')?.outcome).toMatchObject({ _tag: 'Failed' })
    }),
  ))

const link: Turn = (request) => {
  const first = receipt(completed(request, 'first'))
  const second = receipt(completed(request, 'second'))

  return turn('plan_board', 'link', {
    action: {
      _tag: 'Edit',
      task: second.created?.[0] ?? 'missing',
      version: 1,
      needs: [first.created?.[0] ?? 'missing'],
      reason: 'The fix needs the failing fixture',
    },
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
        turn('plan_board', 'first', create()),
        turn('plan_board', 'second', create({ title: 'Fix' })),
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

      expect(linked).toMatchObject({
        objective: second.objective,
        revision: 4,
        task: second.created?.[0] ?? 'missing',
        version: 2,
      })

      expect(resumed.requestAt(0).runId).toBe(last.runId)

      expect(snapshot(completed(resumed.requestAt(1), 'restored'))).toMatchObject({
        objective: linked.objective,
        revision: 4,
        ready: [first.created?.[0]],
        tasks: [
          { id: first.created?.[0], needs: [] },
          { id: second.created?.[0], needs: [first.created?.[0]] },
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
        turn('plan_board', 'first', create()),
        fix,
        staleEdit,
        turn('open_team', 'retry', {}),
        turn('board', 'read'),
        turn('post_room', 'post', { text: 'Import reproduction is ready to take.' }),
        reply('Planned.'),
      ]

      const server = yield* planningServer(fixture, turns)
      const { provider } = server
      const workspace = yield* server.execution.changes.subscribeWorkspace(() => false, [])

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
      expect(receipt(completed(last, 'retry'))).toEqual({ ...opened, revision: 3 })

      expect(resultOf(last, 'stale')?.outcome).toMatchObject({
        _tag: 'Failed',
        message: expect.stringContaining('"title":"Reproduce failure"'),
      })

      expect(board).toMatchObject({
        origin: id,
        objective: opened.objective,
        revision: 3,
        ready: [first.created?.[0]],
        tasks: [
          { id: first.created?.[0], title: 'Reproduce failure', author: id, needs: [] },
          {
            id: second.created?.[0],
            title: 'Repair import',
            author: id,
            needs: [first.created?.[0]],
          },
        ],
      })

      yield* workspace.take

      const channel = yield* Effect.fromNullishOr(server.rooms.summaries[0])
      const page = yield* server.rooms.read({ ...channel, limit: 10 })

      expect(channel.project).toBe(cwd)

      expect(page.posts).toMatchObject([
        { text: 'Import reproduction is ready to take.', author: { _tag: 'Thread', thread: id } },
      ])

      expect(JSON.stringify([board, page])).not.toContain(privateReference)
    }),
  ))

test('a text of a colleague reaches the model with its invisible characters escaped', () =>
  run(
    Effect.gen(function* () {
      const fixture = yield* threadProject
      const { id } = fixture
      const hidden = 'A\u007f\u009f\u2028\u2029B'
      const escaped = String.raw`"expected":"A\u007f\u009f\u2028\u2029B"`

      const server = yield* planningServer(fixture, [
        open,
        turn('plan_board', 'first', create({ expected: hidden })),
        turn('board', 'read'),
        staleEdit,
        turn('work_board', 'claim', { action: { _tag: 'Claim' } }),
        reply('Read.'),
      ])

      yield* server.execution.submit({ id, inputId: InputId.make('plan'), text })

      yield* runsEnded(server, id, 1)

      const last = server.provider.requestAt(5)

      expect(completed(last, 'read')).toContain(escaped)
      expect(completed(last, 'claim')).toContain(escaped)

      expect(resultOf(last, 'stale')?.outcome).toMatchObject({
        message: expect.stringContaining(escaped),
      })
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
