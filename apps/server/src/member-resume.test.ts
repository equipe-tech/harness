import { expect, test } from 'bun:test'

import { BoardReceipt } from '@harness/contracts/board'
import { InputId, RunId, ToolCallId } from '@harness/contracts/ids'
import { Deferred, Effect, Schema, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import { hold } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { answer, pendingQuestion } from './board-consent.fixture.ts'
import { resumedText } from './board-dispatch.ts'
import { turn } from './board-expansion.fixture.ts'
import { recordedMemberStop } from './board-member-stop.ts'
import { timed } from './room-delivery.fixture.ts'
import { pollUntil, reply, resultOf, run, startedInput, tagged } from './scenario.test-utils.ts'
import { approveProposal, reservedBoard } from './team-board.fixture.ts'
import { openedTeam } from './team-stop.fixture.ts'
import { makeThreadChanges } from './thread-changes.ts'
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

test('a stop withdraws the return that the user approved before it', () =>
  timed(
    Effect.gen(function* () {
      const { decide, invite, sql, target } = yield* stoppedMember(2000)

      const { stopMember } = recordedMemberStop(sql, {
        changes: makeThreadChanges(),
        stopMember: () => Effect.succeed('AlreadyStopped'),
      })

      yield* decide('Resume')

      const saved = yield* invite('repeat')
      const request = saved._tag === 'Saved' ? saved.dispatches[0].intent.request : ''

      yield* TestClock.setTime(3000)

      yield* stopMember(target, 0)

      expect(
        yield* sql`SELECT retired FROM board_invitations WHERE input_id=${request}`.values,
      ).toEqual([[1]])

      expect(yield* Effect.flip(invite('again'))).toMatchObject({ reason: 'Stopped' })
    }),
  ))

test('a stop that cannot be recorded still stops the member and is not confirmed', () =>
  timed(
    Effect.gen(function* () {
      const { sql, target } = yield* reservedBoard
      const stopped: Array<string> = []

      yield* sql`
        CREATE TRIGGER failing_stop BEFORE INSERT ON board_stops
        BEGIN SELECT RAISE(ABORT, 'The database is busy'); END
      `

      const { stopMember } = recordedMemberStop(sql, {
        changes: makeThreadChanges(),
        stopMember: (member) =>
          Effect.sync(() => {
            stopped.push(member)

            return 'Stopped'
          }),
      })

      expect(yield* Effect.flip(stopMember(target, 0))).toMatchObject({ reason: 'Unavailable' })
      expect(stopped).toEqual([target])
    }),
  ))

test('a second stop of a stopped member counts, so an earlier message asks nothing', () =>
  run(
    Effect.gen(function* () {
      const { plan, serve, source, store, target } = yield* openedTeam
      const stoppedAgain = yield* Deferred.make<void>()
      const asking = yield* Deferred.make<void>()

      yield* store.append(source, ended(plan('open').runId))

      const invite: Turn = (request) =>
        Stream.unwrap(
          Deferred.succeed(asking, undefined).pipe(
            Effect.andThen(Deferred.await(stoppedAgain)),
            Effect.as(turn('invite_peers', 'ask', { members: [target] })(request)),
          ),
        )

      const { execution, provider, stop } = yield* serve(
        new Map([[source, [invite, reply('I go on without it.')]]]),
      )

      yield* stop(target)

      yield* execution.submit({
        id: source,
        inputId: InputId.make('resume'),
        text: 'Resume the team.',
      })

      yield* Deferred.await(asking)

      yield* stop(target)

      yield* Deferred.succeed(stoppedAgain, undefined)

      yield* pollUntil(store.read(source), (events) => tagged(events, 'RunEnded').length === 2)

      const last = yield* Effect.fromNullishOr(provider.requests.at(-1))

      expect(resultOf(last, 'ask')?.outcome).toMatchObject({
        _tag: 'Failed',
        message: expect.stringContaining('The user stopped this member'),
      })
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
