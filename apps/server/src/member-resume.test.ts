import { expect, test } from 'bun:test'

import { BoardReceipt } from '@harness/contracts/board'
import { InputId, RunId, ToolCallId } from '@harness/contracts/ids'
import { Deferred, Effect, Schema } from 'effect'

import { hold } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { answer, pendingQuestion } from './board-consent.fixture.ts'
import { resumedText } from './board-dispatch.ts'
import { turn } from './board-expansion.fixture.ts'
import { timed } from './room-delivery.fixture.ts'
import { pollUntil, reply, run, startedInput, tagged } from './scenario.test-utils.ts'
import { approveProposal, reservedBoard } from './team-board.fixture.ts'
import { openedTeam } from './team-stop.fixture.ts'
import { ended, userStops } from './thread-requests.events.fixture.ts'
import { completed } from './thread-requests.fixture.ts'
import type { Turn } from './thread-requests.fixture.ts'

const stoppedMember = Effect.fnUntraced(function* (messageAt: number, stopAt = 1000) {
  const team = yield* reservedBoard
  const { asSource, board, plan, review, source, sql, store, target } = team
  const runId = RunId.make('resuming')
  const call = (name: string) => ({ threadId: source, runId, toolCallId: ToolCallId.make(name) })

  const stop = (at: number) =>
    store
      .append(target, userStops(review('work').runId))
      .pipe(
        Effect.tap(
          ({ sequence }) =>
            sql`UPDATE thread_events SET recorded_at=${at} WHERE thread_id=${target} AND sequence=${sequence}`,
        ),
      )

  yield* team.accept()

  yield* stop(stopAt)

  yield* store.appendBatch(source, [
    ended(plan('open').runId),
    ...startedInput(InputId.make('resume'), runId),
  ])

  yield* sql`UPDATE thread_events SET recorded_at=${messageAt} WHERE thread_id=${source}`

  const invite = (name: string) => asSource(board.invite(call(name), { members: [target] }, true))

  const ask = Effect.flatMap(invite('ask'), (asked) =>
    asked._tag === 'Confirm' ? Effect.succeed(asked) : Effect.die('Expected a question'),
  )

  const decide = (choice: string) =>
    Effect.flatMap(ask, (asked) => approveProposal(team, call('ask'), asked, choice))

  return { ...team, stop, invite, ask, decide }
})

test('the user resumes exactly the members that it stopped, and they keep their own work', () =>
  timed(
    Effect.gen(function* () {
      const { ask, decide, invite, target } = yield* stoppedMember(2000)

      expect((yield* ask).proposal).toEqual({
        _tag: 'Resume',
        members: [{ member: target, stoppedAt: 1000 }],
      })

      yield* decide('Resume')

      expect(yield* invite('repeat')).toMatchObject({
        _tag: 'Saved',
        dispatches: [{ closed: false, intent: { target, text: resumedText } }],
      })
    }),
  ))

test('a refusal holds until the user writes again', () =>
  timed(
    Effect.gen(function* () {
      const { decide, invite, store, target } = yield* stoppedMember(2000)

      yield* decide('Keep stopped')

      expect(yield* Effect.flip(invite('insist'))).toMatchObject({ reason: 'KeptStopped' })
      expect(tagged(yield* store.read(target), 'InputQueued')).toHaveLength(1)
    }),
  ))

test('a later stop ends the approval of an earlier one', () =>
  timed(
    Effect.gen(function* () {
      const { decide, invite, stop } = yield* stoppedMember(2000)

      yield* decide('Resume')

      yield* stop(3000)

      expect(yield* Effect.flip(invite('repeat'))).toMatchObject({ reason: 'Stopped' })
    }),
  ))

test('without a message of the user after the stop there is no question', () =>
  timed(
    Effect.gen(function* () {
      const { invite } = yield* stoppedMember(500)

      expect(yield* Effect.flip(invite('ask'))).toMatchObject({ reason: 'Stopped' })
    }),
  ))

const receipt = Schema.decodeUnknownSync(Schema.fromJsonString(BoardReceipt))

const finish: Turn = (request) => {
  const { task = '', attempt = '' } = receipt(completed(request, 'continue'))

  return turn('work_board', 'finish', {
    action: { _tag: 'Complete', task, attempt, result: 'Fixed', evidence: 'The check passed' },
  })(request)
}

test('a team stopped in the middle of a task finishes it after one approval and a restart', () =>
  run(
    Effect.gen(function* () {
      const team = yield* openedTeam
      const { asSource, board, database, plan, serve, source, sql, store, target } = team

      const created = yield* asSource(
        board.mutate(plan('create'), {
          action: { _tag: 'Create', tasks: [{ title: 'Fix', expected: 'Passes', needs: [] }] },
        }),
      )

      const [task = ''] = created.created ?? []
      const working = yield* Deferred.make<void>()
      const invite = (id: string) => turn('invite_peers', id, { members: [target] })
      const claim = (id: string) => turn('work_board', id, { action: { _tag: 'Claim', task } })
      const room = { database, source }

      yield* store.append(source, ended(plan('create').runId))

      yield* Effect.scoped(
        Effect.gen(function* () {
          const { execution, stop } = yield* serve(
            new Map([
              [target, [claim('claim'), () => hold(working)]],
              [source, [invite('ask')]],
            ]),
          )

          yield* execution.submit({ id: target, inputId: InputId.make('work'), text: 'Fix it.' })

          yield* Deferred.await(working)

          yield* stop()

          yield* execution.submit({
            id: source,
            inputId: InputId.make('resume'),
            text: 'Resume the team and finish everything.',
          })

          yield* pollUntil(
            store.read(source),
            (events) =>
              tagged(events, 'QuestionAsked').at(-1)?.team?._tag === 'Resume' &&
              !execution.agentBusy(source),
          )
        }),
      )

      const server = yield* serve(
        new Map([
          [source, [invite('repeat'), reply('The team works again.')]],
          [target, [claim('continue'), finish, reply('Done.')]],
        ]),
      )

      const pending = yield* pendingQuestion(room, server)

      expect(pending.questions[0]?.preview).toContain('continues "Fix"')

      yield* server.execution.submit(
        answer(source, pending, { _tag: 'Answered', answers: [{ choices: ['Resume'] }] }),
      )

      yield* pollUntil(
        sql`SELECT json_extract(body,'$.state._tag'), json_extract(body,'$.state.member') FROM board_tasks`
          .values,
        ([saved]) => saved?.[0] === 'Completed' && saved[1] === target,
      )
    }),
  ))
