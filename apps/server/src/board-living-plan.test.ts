import { expect, test } from 'bun:test'

import { InputId, ToolCallId } from '@harness/contracts/ids'
import { Effect, Schema } from 'effect'

import { dispatched, reviewer } from './board-dispatch.fixture.ts'
import { turn } from './board-expansion.fixture.ts'
import { timed } from './room-delivery.fixture.ts'
import { reply, resultOf, run, threadProject } from './scenario.test-utils.ts'
import { planningServer, privateReference } from './team-board.fixture.ts'
import { completed, names, runsEnded } from './thread-requests.fixture.ts'

const create = { _tag: 'Create', title: 'Reproduce', expected: 'Failing fixture', needs: [] }
const readJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))

const joined = Effect.gen(function* () {
  const team = yield* dispatched
  const { store, target, receipt, accepted } = team

  yield* store.appendBatch(target, [receipt, accepted])

  const member = (name: string) => ({
    threadId: target,
    runId: reviewer,
    toolCallId: ToolCallId.make(name),
  })

  return { ...team, member }
})

test('a team opens from the request alone, with no goal, criteria or reviewer', () =>
  run(
    Effect.gen(function* () {
      const fixture = yield* threadProject
      const { id } = fixture

      const server = yield* planningServer(fixture, [
        turn('open_team', 'open', {}),
        turn('plan_board', 'create', { revision: 1, action: create }),
        turn('board', 'read', {}),
        reply('Planned.'),
      ])

      yield* server.execution.submit({
        id,
        inputId: InputId.make('plan'),
        text: 'Investigate the import with a team. ' + privateReference,
      })

      yield* runsEnded(server, id, 1)

      const last = server.provider.requests.at(-1)

      expect(last && resultOf(last, 'open')?.outcome).toMatchObject({ _tag: 'Completed' })

      const request = server.provider.requestAt(3)
      const board = readJson(completed(request, 'read'))

      expect(board).toMatchObject({ origin: id, revision: 2, tasks: [{ title: 'Reproduce' }] })

      for (const field of ['goal', 'criteria', 'review']) {
        expect(board).not.toHaveProperty(field)
      }

      expect(JSON.stringify(board)).not.toContain(privateReference)
      expect(names(request)).not.toContain('review_board')
    }),
  ))

test('discarding a task asks what happens to its dependents and moves them to the replacement', () =>
  timed(
    Effect.gen(function* () {
      const { board, plan, asSource, asTarget, member } = yield* joined

      const add = Effect.fnUntraced(function* (
        title: string,
        revision: number,
        needs: ReadonlyArray<string> = [],
      ) {
        const added = yield* asSource(
          board.planning(plan(title), { revision, action: { ...create, title, needs } }),
        )

        return yield* Effect.fromNullishOr('task' in added ? added.task : undefined)
      })

      const wide = yield* add('Reproduce everywhere', 2)
      const fix = yield* add('Fix', 3, [wide])
      const narrow = yield* add('Reproduce on macOS', 4)
      const discard = { _tag: 'Cancel', task: wide, reason: 'Only macOS fails' }

      const { reason } = yield* Effect.flip(
        asTarget(board.planning(member('drop'), { revision: 5, action: discard })),
      )

      expect<string>(reason).toBe('HasDependents')

      yield* asTarget(
        board.planning(member('replace'), {
          revision: 5,
          action: { ...discard, replacedBy: [narrow] },
        }),
      )

      expect(yield* asSource(board.planning(plan('read')))).toMatchObject({
        revision: 6,
        ready: [narrow],
        tasks: [
          { id: wide, state: { _tag: 'Cancelled', reason: 'Only macOS fails' } },
          { id: fix, needs: [narrow], state: { _tag: 'Open' } },
          { id: narrow, state: { _tag: 'Open' } },
        ],
      })
    }),
  ))

test('any member can rewrite a task that nobody took and the reason stays on it', () =>
  timed(
    Effect.gen(function* () {
      const { board, plan, asSource, asTarget, member, target } = yield* joined

      const added = yield* asSource(board.planning(plan('create'), { revision: 2, action: create }))

      const task = yield* Effect.fromNullishOr('task' in added ? added.task : undefined)

      const change = {
        title: 'Reproduce with a stale lockfile',
        expected: 'A fixture that fails on install',
      }

      const reason = 'The cause is the lockfile'
      const edit = { _tag: 'Edit', task, ...change, reason }

      const outcome = yield* asTarget(
        board.planning(member('edit'), { revision: 3, action: edit }),
      ).pipe(Effect.match({ onFailure: (error) => error.reason, onSuccess: () => 'Saved' }))

      expect(outcome).toBe('Saved')

      expect(yield* asSource(board.planning(plan('read')))).toMatchObject({
        revision: 4,
        ready: [task],
        tasks: [{ id: task, ...change, lastEdit: { member: target, reason } }],
      })
    }),
  ))
