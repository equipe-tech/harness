import { expect, test } from 'bun:test'

import { residentDatabaseWorkers, serverDatabase } from '@harness/agent-loop/thread-database'
import { BoardReceipt } from '@harness/contracts/board'
import { InputId } from '@harness/contracts/ids'
import { Effect, Schema, Stream } from 'effect'

import {
  assistantText,
  toolCall,
  responseEnded,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { turn } from './board-expansion.fixture.ts'
import { pollUntil, reply, run, tagged, threadProject } from './scenario.test-utils.ts'
import { criteria, planningServer } from './team-board.fixture.ts'
import { completed } from './thread-requests.fixture.ts'
import type { Turn } from './thread-requests.fixture.ts'

const receipt = Schema.decodeUnknownSync(Schema.fromJsonString(BoardReceipt))

const review = {
  revision: 5,
  generation: 1,
  assessment: 'Reviewed the regression test and verified the build.',
  report: 'Import verified.',
}

const start: ReadonlyArray<Turn> = [
  turn('open_team', 'open', { criteria }),
  turn('plan_board', 'create', {
    revision: 2,
    action: {
      _tag: 'Create',
      title: 'Check imports',
      expected: 'Test and review',
      needs: [],
      guaranteed: true,
    },
  }),
  turn('work_board', 'claim', { revision: 3, action: { _tag: 'Claim' } }),
  (request) => {
    const { task, attempt } = receipt(completed(request, 'claim'))

    return turn('work_board', 'complete', {
      revision: 4,
      action: {
        _tag: 'Complete',
        task: task ?? '',
        attempt: attempt ?? '',
        result: 'Import fixed.',
        evidence: 'CSV regression test and build pass.',
      },
    })(request)
  },
  turn('board', 'read', {}),
]

const follow = (turns: ReadonlyArray<Turn>) =>
  run(
    Effect.gen(function* () {
      const team = yield* threadProject
      const { id, database } = team

      return yield* Effect.gen(function* () {
        const { execution, store, provider } = yield* planningServer(team, [...start, ...turns])

        yield* execution.submit({
          id,
          inputId: InputId.make('user'),
          text: 'Fix the import and check the evidence.',
        })

        const frames = yield* execution
          .follow({ id, after: 0, resume: false })
          .pipe(Stream.runCollect)

        const history = yield* store.read(id)

        return {
          followed: frames.flatMap((frame) =>
            frame._tag === 'EventAppended' ? [frame.event] : [],
          ),
          history,
          calls: provider.requests.length,
        }
      }).pipe(Effect.provide(residentDatabaseWorkers(database)), Effect.scoped)
    }),
  )

test('resident follow includes the single committed answer before releasing the sealing run', async () => {
  const { followed, history, calls } = await follow([turn('review_board', 'seal', review)])

  expect(followed.slice(-2)).toMatchObject([
    { _tag: 'RunEnded' },
    { _tag: 'BoardReportDelivered', text: 'Import verified.' },
  ])

  expect(followed).toEqual([...history])
  expect(tagged(followed, 'BoardReportDelivered')).toHaveLength(1)
  expect(calls).toBe(6)
})

test.each(['before', 'after'])(
  'assistant prose %s a review call cannot produce two final answers',
  async (position) => {
    const call = toolCall('review_board', 'seal', review)
    const text = assistantText('A conflicting answer.')
    const events = position === 'before' ? [text, call] : [call, text]

    const { history, calls } = await follow([
      () => Stream.make(...events, responseEnded('ToolUse')),
      reply('Review withheld.'),
    ])

    expect(tagged(history, 'BoardReportDelivered')).toEqual([])

    expect(tagged(history, 'ToolCallFinished').at(-1)).toMatchObject({
      toolCallId: 'seal',
      outcome: { _tag: 'Failed' },
    })

    expect(calls).toBe(7)
  },
)

test('an automatic transaction rollback on the resident writer releases follow and preserves the report for retry', () =>
  run(
    Effect.gen(function* () {
      const team = yield* threadProject
      const { id, database } = team

      yield* Effect.gen(function* () {
        const {
          writer: { sql },
        } = yield* Effect.fromNullishOr(yield* serverDatabase(database))

        const { execution, rooms, store, provider } = yield* planningServer(team, [
          ...start,
          turn('review_board', 'seal', review),
        ])

        yield* sql`CREATE TRIGGER rollback_report BEFORE INSERT ON board_report_receipts
     BEGIN SELECT RAISE(ROLLBACK,'Receipt refused'); END`

        yield* execution.submit({ id, inputId: InputId.make('one'), text: 'Fix and review.' })

        const streamed = yield* execution
          .follow({ id, after: 0, resume: false })
          .pipe(Stream.runCollect)

        expect(streamed.at(-1)).toMatchObject({
          _tag: 'EventAppended',
          event: { _tag: 'RunEnded' },
        })

        expect(execution.agentBusy(id)).toBe(false)
        expect((yield* store.read(id)).at(-1)?._tag).toBe('RunEnded')
        expect(yield* sql`SELECT count(*) FROM board_report_receipts`.values).toEqual([[0]])

        const queued = yield* sql`SELECT delivery_id FROM board_reports`.values

        expect(queued).toHaveLength(1)

        yield* sql`DROP TRIGGER rollback_report`

        yield* rooms.refresh

        const events = yield* pollUntil(
          store.read(id),
          (saved) => tagged(saved, 'BoardReportDelivered').length > 0,
        )

        expect(tagged(events, 'BoardReportDelivered')).toMatchObject([{ text: 'Import verified.' }])
        expect(yield* sql`SELECT delivery_id FROM board_report_receipts`.values).toEqual(queued)
        expect(provider.requests).toHaveLength(6)
      }).pipe(Effect.provide(residentDatabaseWorkers(database)), Effect.scoped)
    }),
  ))

test('an automatic rollback of the seal returns a tool failure and releases the resident run', () =>
  run(
    Effect.gen(function* () {
      const team = yield* threadProject
      const { id, database } = team

      yield* Effect.gen(function* () {
        const {
          writer: { sql },
        } = yield* Effect.fromNullishOr(yield* serverDatabase(database))

        const { execution, store } = yield* planningServer(team, [
          ...start,
          turn('review_board', 'seal', review),
          reply('The review could not be saved.'),
        ])

        yield* sql`CREATE TRIGGER rollback_seal BEFORE INSERT ON board_reports
          BEGIN SELECT RAISE(ROLLBACK,'Seal refused'); END`

        yield* execution.submit({ id, inputId: InputId.make('one'), text: 'Fix and review.' })

        yield* execution.follow({ id, after: 0, resume: false }).pipe(Stream.runDrain)

        const history = yield* store.read(id)

        expect(yield* sql`SELECT sealed_revision FROM board_reviewers`.values).toEqual([[null]])
        expect(yield* sql`SELECT * FROM board_reports`).toEqual([])

        expect(tagged(history, 'ToolCallFinished').at(-1)).toMatchObject({
          toolCallId: 'seal',
          outcome: { _tag: 'Failed' },
        })

        expect(history.at(-1)?._tag).toBe('RunEnded')
        expect(execution.agentBusy(id)).toBe(false)
      }).pipe(Effect.provide(residentDatabaseWorkers(database)), Effect.scoped)
    }),
  ))
