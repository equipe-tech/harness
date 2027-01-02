import { expect, test } from 'bun:test'

import type { BoardCriteria } from '@harness/contracts/board'
import { InputId, RunId, ToolCallId } from '@harness/contracts/ids'
import { replyText } from '@harness/contracts/question'
import { Effect } from 'effect'

import { decision, readyReport } from './board-report.fixture.ts'
import { pendingBoardReports } from './board-reports.ts'
import { run, startedInput } from './scenario.test-utils.ts'
import { criteria, withTeam } from './team-board.fixture.ts'
import { startedTests } from './thread-requests.events.fixture.ts'

const helping = RunId.make('helping')
const report = 'Build verified.'
const docs = { _tag: 'Create', title: 'Write docs', expected: 'A guide', needs: [] } as const

const guarded = Effect.gen(function* () {
  const team = yield* readyReport
  const { target, store } = team

  yield* store.appendBatch(target, startedInput(InputId.make('help'), helping))

  const member = (name: string) => ({
    threadId: target,
    runId: helping,
    toolCallId: ToolCallId.make(name),
  })

  return { ...team, member }
})

test('delivery waits only for the guaranteed tasks and ends the guarantee, not the Board', () =>
  run(
    Effect.gen(function* () {
      const team = yield* guarded
      const { board, asSource, asTarget, plan, member, source, target, store, sql } = team

      const { task } = yield* asTarget(board.mutate(member('add'), { revision: 5, action: docs }))
      const other = yield* Effect.fromNullishOr(task)

      yield* asTarget(board.mutate(member('claim'), { revision: 6, action: { _tag: 'Claim' } }))

      yield* store.append(target, startedTests(helping, 9))

      const read = asSource(board.read(plan('read')))

      expect(yield* read).toMatchObject({ revision: 7, review: { status: 'Ready' } })

      yield* store.append(source, team.call(decision(report, 7)))

      const deliveryId = yield* Effect.fromNullishOr(yield* team.review(report, board, 7))

      expect(yield* read).toMatchObject({
        revision: 7,
        review: { status: 'Sealed', reviewer: source, generation: 1 },
        tasks: [{ state: { _tag: 'Completed' } }, { state: { _tag: 'Claimed', member: target } }],
      })

      const late = asSource(
        board.mutate(plan('late'), { revision: 7, action: { ...docs, guaranteed: true } }),
      )

      expect(yield* Effect.flip(late)).toMatchObject({ reason: 'InvalidInput' })

      yield* asSource(board.mutate(plan('next'), { revision: 7, action: docs }))

      yield* asTarget(
        board.planning(member('guarantee'), {
          revision: 8,
          action: { _tag: 'Guarantee', criteria: 'The guide is clear', tasks: [other] },
        }),
      )

      expect(yield* read).toMatchObject({
        revision: 9,
        review: {
          criteria: 'The guide is clear',
          reviewer: target,
          generation: 2,
          status: 'Working',
        },
      })

      expect(yield* pendingBoardReports(sql)).toEqual([{ deliveryId, threadId: source }])
    }),
  ))

test('a reviewer that leaves frees the active guarantee for another member', () =>
  run(
    Effect.gen(function* () {
      const team = yield* guarded
      const { board, asTarget, member, source, target, policy, project } = team
      const read = asTarget(board.read(member('read')))

      const take = (revision: number) =>
        asTarget(
          board.planning(member('guarantee-' + revision), {
            revision,
            action: { _tag: 'Guarantee', criteria: 'The guide is clear', tasks: [] },
          }),
        )

      expect(yield* Effect.flip(take(5))).toMatchObject({ reason: 'GuaranteeActive' })

      yield* policy.group({ action: 'remove', project, threads: [source] })

      expect((yield* read).review).toEqual({
        criteria,
        reviewer: null,
        generation: 2,
        status: 'Ready',
      })

      yield* take(6)

      const { revision, review, tasks } = yield* read

      expect(revision).toBe(7)

      expect(review).toEqual({
        criteria: 'The guide is clear',
        reviewer: target,
        generation: 3,
        status: 'Working',
      })

      expect(tasks).toHaveLength(1)
      expect(tasks[0]).not.toHaveProperty('guaranteed')
    }),
  ))

test('an invited run cannot start a guarantee', () =>
  withTeam(({ board, review, plan }) =>
    Effect.gen(function* () {
      const start = board.planning(review('guarantee'), {
        revision: 2,
        action: { _tag: 'Guarantee', criteria, tasks: [] },
      })

      expect(yield* Effect.flip(start)).toMatchObject({ reason: 'Denied' })
      expect(yield* board.read(plan('read'))).not.toHaveProperty('review')
    }),
  ))

test('criteria change or end only after the user approves the exact proposal', () =>
  run(
    Effect.gen(function* () {
      const { board, asSource, plan, source, store } = yield* readyReport
      const read = asSource(board.read(plan('read')))

      const approve = Effect.fnUntraced(function* (command: BoardCriteria, choice: string) {
        const identity = plan('criteria-' + command.revision)
        const { runId, toolCallId } = identity
        const change = asSource(board.changeCriteria(identity, command))
        const asked = yield* change

        if (asked._tag !== 'Confirm') {
          return yield* Effect.die('Expected a question')
        }

        const questions = [asked.question]
        const reply = { _tag: 'Answered', answers: [{ choices: [choice] }] } as const
        const before = yield* store.read(source)

        const question = yield* store.append(source, {
          _tag: 'QuestionAsked',
          runId,
          toolCallId,
          questions,
          team: asked.proposal,
        })

        expect(yield* Effect.flip(change)).toMatchObject({ reason: 'Denied' })

        yield* store.append(source, {
          _tag: 'QuestionAnswered',
          runId,
          toolCallId,
          inputId: InputId.make('approval-' + before.length),
          teamQuestionSequence: question.sequence,
          text: replyText(questions, reply),
          reply,
        })

        return yield* change
      })

      const stricter = 'Build passes on Linux too'

      const refuse = (criteria: string) =>
        Effect.flip(
          approve({ revision: 5, action: { _tag: 'Criteria', criteria } }, 'Keep the criteria'),
        )

      expect(yield* refuse('Ship today')).toMatchObject({ reason: 'Denied' })
      expect(yield* refuse('Ship tomorrow')).toMatchObject({ reason: 'Denied' })

      expect(
        yield* Effect.flip(
          asSource(
            board.changeCriteria(plan('insist'), {
              revision: 5,
              action: { _tag: 'Criteria', criteria: 'Ship today' },
            }),
          ),
        ),
      ).toMatchObject({ reason: 'Denied' })

      const opened = yield* approve(
        { revision: 5, action: { _tag: 'Criteria', criteria: stricter } },
        'Change the criteria',
      )

      expect(opened).toMatchObject({ _tag: 'Opened', receipt: { revision: 6 } })
      expect((yield* read).review).toMatchObject({ criteria: stricter, generation: 2 })

      yield* approve(
        { revision: 6, action: { _tag: 'Criteria', criteria: null } },
        'End the guarantee',
      )

      expect(yield* read).not.toHaveProperty('review')
    }),
  ))
