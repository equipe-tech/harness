import { expect, test } from 'bun:test'

import { InputId } from '@harness/contracts/ids'
import { replyText } from '@harness/contracts/question'
import { Effect, Stream } from 'effect'

import { responseEnded, toolCall } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import {
  answer,
  approved,
  ask,
  askedAgain,
  grouped,
  pendingQuestion,
  proposal,
  repeat,
} from './board-consent.fixture.ts'
import { timed } from './room-delivery.fixture.ts'
import { createThread, run, tagged } from './scenario.test-utils.ts'
import { approveTeam, criteria, directedBoard, planningServer } from './team-board.fixture.ts'
import type { Turn } from './thread-requests.fixture.ts'

test('a reader that joined after the question needs the user to approve again', () =>
  run(
    Effect.gen(function* () {
      const room = yield* grouped
      const { database, project, policy, group, source, target, sql } = room
      const server = yield* planningServer(room, [proposal, repeat])
      const { pending } = yield* ask(server, room)
      const reader = yield* createThread(database, project)

      yield* policy.group({ action: 'add', project, group, expectedGroup: null, threads: [reader] })

      yield* server.execution.submit(answer(source, pending, approved))

      const history = yield* askedAgain(server, source)

      expect(tagged(history, 'QuestionAsked')[1]?.team).toMatchObject({
        audience: { members: [source, target, reader].sort() },
      })

      const current = yield* pendingQuestion(room, server)

      expect(current.questions[0]?.preview).toContain(`| ID "${reader}"`)
      expect(yield* sql`SELECT id FROM board_objectives`).toEqual([])
    }),
  ))

test('a refused opening stays refused when another thread joins the group', () =>
  timed(
    Effect.gen(function* () {
      const team = yield* directedBoard
      const { board, store, database, policy, project, group, plan, asSource, source, sql } = team
      const open = (id: string) => asSource(board.openTeam(plan(id), {}))
      const asked = yield* open('open')

      if (asked._tag !== 'Confirm') {
        return yield* Effect.die('Expected a question')
      }

      const { runId, toolCallId } = plan('open')
      const questions = [asked.question]
      const reply = { _tag: 'Dismissed' } as const

      const { sequence } = yield* store.append(source, {
        _tag: 'QuestionAsked',
        runId,
        toolCallId,
        questions,
        team: asked.proposal,
      })

      yield* store.append(source, {
        _tag: 'QuestionAnswered',
        runId,
        toolCallId,
        inputId: InputId.make('refusal'),
        teamQuestionSequence: sequence,
        text: replyText(questions, reply),
        reply,
      })

      const reader = yield* createThread(database, project)

      yield* policy.group({ action: 'add', project, group, expectedGroup: null, threads: [reader] })

      expect(yield* Effect.flip(open('again'))).toMatchObject({ reason: 'Denied' })
      expect(yield* sql`SELECT room FROM team_boards`).toEqual([])

      yield* store.appendBatch(source, [
        {
          _tag: 'InputQueued',
          inputId: InputId.make('more'),
          text: 'Go on.',
          delivery: 'Interrupt',
          attachments: [],
          mentions: [],
        },
        { _tag: 'InputAccepted', inputId: InputId.make('more'), runId },
      ])

      expect(yield* open('new')).toMatchObject({ _tag: 'Confirm' })
    }),
  ))

const guaranteed: Turn = () =>
  Stream.make(
    toolCall('open_team', 'guarantee', { criteria: 'Publish the artifact' }),
    responseEnded('ToolUse'),
  )

test('approving the group does not approve criteria that the question did not show', () =>
  run(
    Effect.gen(function* () {
      const room = yield* grouped
      const { source, sql } = room

      const server = yield* planningServer(room, [proposal, guaranteed])
      const { pending: question } = yield* ask(server, room)

      yield* server.execution.submit(answer(source, question, approved))

      const asked = tagged(yield* askedAgain(server, source), 'QuestionAsked')[1]

      expect(asked?.team).toMatchObject({ _tag: 'Open', criteria: 'Publish the artifact' })
      expect(asked?.questions[0]?.preview).toContain('| Publish the artifact')
      expect(yield* sql`SELECT room FROM team_boards`).toEqual([])
    }),
  ))

test('repeating an opening with criteria under the same call ID starts one guarantee', () =>
  timed(
    Effect.gen(function* () {
      const team = yield* directedBoard
      const { board, reopen, plan, asSource, sql } = team
      const call = plan('guarantee')

      const { objective } = yield* asSource(approveTeam(team, plan('open')))
      const receipt = { objective, revision: 2 }

      expect(yield* asSource(board.openTeam(call, { criteria }))).toEqual({
        _tag: 'Opened',
        receipt,
      })

      const restored = yield* reopen()
      const again = asSource(restored.openTeam(call, { criteria }))
      const other = asSource(restored.openTeam(call, { criteria: 'Publish' }))
      const second = asSource(restored.openTeam(plan('second'), { criteria }))

      const create = asSource(
        restored.mutate(call, {
          revision: 2,
          action: { _tag: 'Create', title: 'Review', expected: 'Report', needs: [] },
        }),
      )

      expect(yield* again).toEqual({ _tag: 'Opened', receipt })
      expect(yield* Effect.flip(other)).toMatchObject({ reason: 'Conflict' })
      expect(yield* Effect.flip(create)).toMatchObject({ reason: 'Conflict' })
      expect(yield* Effect.flip(second)).toMatchObject({ reason: 'GuaranteeActive' })

      expect(yield* sql`SELECT criteria, generation FROM board_reviewers`.values).toEqual([
        ['Build passes and change is reviewed', 1],
      ])

      expect(yield* sql`SELECT revision FROM board_objectives`.values).toEqual([[2]])
    }),
  ))
