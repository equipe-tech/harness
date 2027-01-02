import { expect, test } from 'bun:test'

import { BoardReceipt } from '@harness/contracts/board'
import { Effect, Schema } from 'effect'

import { answer, approved, ask } from './board-consent.fixture.ts'
import { turn } from './board-expansion.fixture.ts'
import { deliveryRoom } from './room-delivery.fixture.ts'
import { pollUntil, reply, run, tagged } from './scenario.test-utils.ts'
import { criteria } from './team-board.fixture.ts'
import { completed, conversation, requestServer, runsEnded } from './thread-requests.fixture.ts'
import type { Turn } from './thread-requests.fixture.ts'

const result = 'The CSV importer skips empty rows. Build and review passed.'
const peerPrivate = 'Private review conversation.'
const parse = Schema.decodeUnknownSync(Schema.fromJsonString(BoardReceipt))

const peer: ReadonlyArray<Turn> = [
  turn('work_board', 'take', { revision: 4, action: { _tag: 'Claim' } }),
  (request) => {
    const { task, attempt } = parse(completed(request, 'take'))

    return turn('work_board', 'finish', {
      revision: 5,
      action: {
        _tag: 'Complete',
        task: task ?? '',
        attempt: attempt ?? '',
        result: 'Build and review passed.',
        evidence: 'CSV test and build.',
      },
    })(request)
  },
  reply(peerPrivate),
]

const checkAgain: ReadonlyArray<Turn> = [
  ...peer.slice(0, -1),
  turn('wait_board', 'next-fix', { until: 'Ready' }),
  turn('work_board', 'take-fix', { revision: 7, action: { _tag: 'Claim' } }),
  (request) => {
    const { task, attempt } = parse(completed(request, 'take-fix'))

    return turn('work_board', 'finish-fix', {
      revision: 8,
      action: {
        _tag: 'Complete',
        task: task ?? '',
        attempt: attempt ?? '',
        result: 'Header-only input accepted.',
        evidence: 'New header-only test passes.',
      },
    })(request)
  },
  reply(peerPrivate),
]

const replan: ReadonlyArray<Turn> = [
  turn('plan_board', 'new-work', {
    revision: 6,
    action: {
      _tag: 'Create',
      title: 'Check header-only files',
      expected: 'New test result',
      needs: [],
      guaranteed: true,
    },
  }),
  turn('review_board', 'stale-review', {
    revision: 6,
    generation: 1,
    assessment: 'The previous plan passed.',
    report: 'Premature report.',
  }),
  turn('wait_board', 'review-again', { until: 'Review' }),
  turn('board', 'read-again', {}),
]

const exercise = (again: boolean) =>
  run(
    Effect.gen(function* () {
      const fixture = yield* deliveryRoom
      const { source, target, sql, database, directory } = fixture

      const revision = again ? 9 : 6

      const planner = [
        turn('open_team', 'propose', { criteria }),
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
        turn('invite_peer', 'invite-reviewer', { revision: 3, member: target }),
        turn('wait_board', 'review-wait', { until: 'Review' }),
        turn('board', 'read', {}),
        ...(again ? replan : []),
        turn('review_board', 'seal', {
          revision,
          generation: 1,
          assessment: 'Reviewed the build and new CSV test against the criteria.',
          report: result,
        }),
      ]

      const provider = conversation(
        new Map([
          [source, planner],
          [target, again ? checkAgain : peer],
        ]),
      )

      const server = yield* requestServer(
        database,
        directory,
        provider,
        undefined,
        undefined,
        undefined,
        { teamPlanning: true },
      )

      const { pending } = yield* ask({ ...server, provider }, fixture)

      yield* server.execution.submit(answer(source, pending, approved))

      yield* runsEnded(server, target, 1)

      const observed = yield* pollUntil(server.store.read(source), (history) =>
        history.some(
          (e) =>
            e._tag === 'BoardReportDelivered' ||
            e._tag === 'RunPaused' ||
            (e._tag === 'RunEnded' && e.failure !== undefined),
        ),
      )

      expect(tagged(observed, 'BoardReportDelivered')).toMatchObject([{ text: result, revision }])

      expect(tagged(observed, 'RunEnded')).toHaveLength(1)
      expect(tagged(observed, 'InputQueued')).toHaveLength(1)
      expect(JSON.stringify(observed)).not.toContain(peerPrivate)
      expect(JSON.stringify(yield* server.store.read(target))).not.toContain(result)

      expect(
        yield* sql`SELECT author,thread_id,count(*) FROM room_wakes WHERE counted=1 GROUP BY author,thread_id ORDER BY count(*)`
          .values,
      ).toEqual(
        again
          ? [
              [source, target, 1],
              [target, source, 2],
            ]
          : [[target, source, 1]],
      )

      expect(
        yield* sql`SELECT revision,state FROM board_signals WHERE kind='Review' ORDER BY revision`
          .values,
      ).toEqual(
        again
          ? [
              [6, 'Consumed'],
              [9, 'Consumed'],
            ]
          : [[6, 'Consumed']],
      )

      expect(yield* sql`SELECT count(*) FROM board_invitations`.values).toEqual([[1]])

      expect(yield* sql`SELECT count(*) FROM board_waits WHERE state='Waiting'`.values).toEqual([
        [0],
      ])

      expect(JSON.stringify(tagged(observed, 'BoardReportDelivered'))).not.toContain(
        'Premature report.',
      )

      expect(yield* sql`SELECT * FROM room_posts`).toEqual([])
      expect(yield* sql`SELECT sealed_revision FROM board_reviewers`.values).toEqual([[revision]])

      expect(yield* sql`SELECT recipient,revision FROM board_report_receipts`.values).toEqual([
        [source, revision],
      ])

      expect(provider.requests.filter((request) => request.threadId === source)).toHaveLength(
        again ? 11 : 7,
      )
    }),
  )

test('an ended peer wakes the reviewer for one intentional result in the original DM', () =>
  exercise(false))

test('insufficient evidence leads to a new peer claim and review without a new invitation or premature report', () =>
  exercise(true))
