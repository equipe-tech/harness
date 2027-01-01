import { expect, test } from 'bun:test'

import { ResponseId } from '@harness/contracts/ids'
import type { RunId } from '@harness/contracts/ids'
import { Effect } from 'effect'

import { opened } from './board-dispatch.fixture.ts'
import { run } from './scenario.test-utils.ts'
import { withTeam } from './team-board.fixture.ts'

const end = (runId: RunId) =>
  ({
    _tag: 'ResponseEnded',
    runId,
    responseId: ResponseId.make('assessment'),
    decision: 'End',
    model: 'stub',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    promptCharacters: 0,
  }) as const

test('only the origin reviews an objective and an empty plan cannot be sealed', () =>
  withTeam(({ board, plan, review, reservation, source, store }) =>
    Effect.gen(function* () {
      const { objective } = reservation

      expect(yield* board.read(plan('state'), objective)).toMatchObject({
        origin: source,
        review: { reviewer: source, generation: 1, status: 'Working' },
      })

      const decision = {
        revision: 2,
        generation: 1,
        assessment: 'The prerequisite passed.',
        report: 'Import verified.',
      }

      expect(
        yield* Effect.flip(
          board.review(review('impersonate'), decision, end(review('impersonate').runId)),
        ),
      ).toMatchObject({
        reason: 'Denied',
      })

      const identity = plan('premature')
      const boundary = end(identity.runId)

      yield* store.append(source, {
        _tag: 'ItemCompleted',
        runId: identity.runId,
        responseId: boundary.responseId,
        item: {
          _tag: 'ToolCall',
          toolCallId: identity.toolCallId,
          name: 'review_board',
          arguments: decision,
        },
      })

      expect(yield* Effect.flip(board.review(identity, decision, boundary))).toMatchObject({
        reason: 'NotReady',
      })
    }),
  ))

const assessment = {
  revision: 4,
  generation: 1,
  assessment: 'Both build and review passed.',
  report: 'Import verified.',
}

const completed = Effect.gen(function* () {
  const room = yield* opened
  const { board, plan, asSource, objective } = room

  yield* asSource(
    board.mutate(plan('new'), {
      objective,
      revision: 1,
      action: { _tag: 'Create', title: 'Verify import', expected: 'Test and review', needs: [] },
    }),
  )

  const claim = yield* asSource(
    board.mutate(plan('claim'), { objective, revision: 2, action: { _tag: 'Claim' } }),
  )

  const task = yield* Effect.fromNullishOr(claim.task)
  const attempt = yield* Effect.fromNullishOr(claim.attempt)

  yield* asSource(
    board.mutate(plan('submit'), {
      objective,
      revision: 3,
      action: {
        _tag: 'Complete',
        task,
        attempt,
        result: 'Pass',
        evidence: 'Checked test and review.',
      },
    }),
  )

  return room
})

const ready = Effect.gen(function* () {
  const room = yield* completed
  const { board, plan, asSource, store, source } = room
  const identity = plan('judge')
  const boundary = end(identity.runId)

  yield* store.append(source, {
    _tag: 'ItemCompleted',
    runId: identity.runId,
    responseId: boundary.responseId,
    item: {
      _tag: 'ToolCall',
      toolCallId: identity.toolCallId,
      name: 'review_board',
      arguments: assessment,
    },
  })

  const decide = (input = assessment) => asSource(board.review(identity, input, boundary))

  return { ...room, identity, decide }
})

test('task completion offers review, not a seal; stale assignment, changed evidence and conflicting replay cannot deliver', () =>
  run(
    Effect.gen(function* () {
      const { board, objective, plan, decide, asSource, sql, source, store } = yield* ready
      const read = asSource(board.read(plan('status'), objective))

      expect((yield* read).review).toEqual({ status: 'Ready', reviewer: source, generation: 1 })
      expect(yield* sql`SELECT text FROM board_reports`).toEqual([])

      for (const input of [{ revision: 3 }, { generation: 2 }]) {
        expect(yield* Effect.flip(decide({ ...assessment, ...input }))).toMatchObject({
          reason: 'Changed',
        })
      }

      expect(
        yield* Effect.flip(decide({ ...assessment, report: 'Copy private material instead.' })),
      ).toMatchObject({ reason: 'InvalidInput' })

      yield* decide()

      const sealed = yield* store.read(source)

      yield* decide()

      expect(yield* store.read(source)).toEqual(sealed)

      expect(
        yield* Effect.flip(decide({ ...assessment, assessment: 'Reinterpreted.' })),
      ).toMatchObject({ reason: 'Conflict' })

      expect(yield* sql`SELECT revision, text FROM board_reports`.values).toEqual([
        [4, 'Import verified.'],
      ])

      expect(JSON.stringify(yield* sql`SELECT command FROM board_operations`)).not.toContain(
        assessment.report,
      )

      expect((yield* read).review).toEqual({ status: 'Sealed', reviewer: source, generation: 1 })

      expect(
        yield* Effect.flip(
          asSource(
            board.mutate(plan('reopen'), {
              objective,
              revision: 4,
              action: { _tag: 'Create', title: 'Retry', expected: 'Unchecked', needs: [] },
            }),
          ),
        ),
      ).toMatchObject({ reason: 'Changed' })

      expect(yield* sql`SELECT revision FROM board_objectives`.values).toEqual([[4]])
    }),
  ))

test.each(['ABORT', 'IGNORE'])(
  'an outbox failure (%s) rolls back seal, tool settlement and journal before a clean retry',
  (mode) =>
    run(
      Effect.gen(function* () {
        const { sql, decide, store, source } = yield* ready
        const history = yield* store.read(source)
        const statement = mode === 'IGNORE' ? 'RAISE(IGNORE)' : "RAISE(ABORT, 'Outbox unavailable')"

        yield* sql.unsafe(`CREATE TRIGGER refuse_delivery BEFORE INSERT ON board_reports
    WHEN (SELECT sealed_revision FROM board_reviewers WHERE objective=NEW.objective)=4
    BEGIN SELECT ${statement}; END`)

        expect(yield* Effect.flip(decide())).toMatchObject({ reason: 'Unavailable' })
        expect(yield* sql`SELECT sealed_revision FROM board_reviewers`.values).toEqual([[null]])
        expect(yield* sql`SELECT count(*) FROM board_operations`.values).toEqual([[4]])
        expect(yield* store.read(source)).toEqual(history)

        yield* sql`DROP TRIGGER refuse_delivery`

        yield* decide()

        expect(yield* sql`SELECT revision, text FROM board_reports`.values).toEqual([
          [4, 'Import verified.'],
        ])
      }),
    ),
)

test('a read cannot attribute legacy evidence but a later revision keeps its real actor', () =>
  run(
    Effect.gen(function* () {
      const { source, store, sql, reopen, objective, asSource, plan, board } = yield* completed

      yield* sql`DELETE FROM board_reviews`

      yield* sql`DELETE FROM board_reviewers`

      yield* reopen()

      yield* reopen()

      const read = plan('read')

      expect(yield* asSource(board.read(read, objective))).toMatchObject({
        review: { status: 'Ready', reviewer: source, generation: 1 },
      })

      yield* store.append(source, {
        _tag: 'ToolCallFinished',
        runId: read.runId,
        toolCallId: read.toolCallId,
        outcome: { _tag: 'Completed', content: 'Board read.' },
      })

      yield* reopen()

      const offers = sql`SELECT revision,state,actor FROM board_reviews`.values

      expect(yield* offers).toEqual([])

      yield* asSource(
        board.mutate(plan('new-scope'), {
          objective,
          revision: 4,
          action: { _tag: 'Create', title: 'Verify export', expected: 'A new check', needs: [] },
        }),
      )

      const claimed = yield* asSource(
        board.mutate(plan('claim-new'), { objective, revision: 5, action: { _tag: 'Claim' } }),
      )

      const task = yield* Effect.fromNullishOr(claimed.task)
      const attempt = yield* Effect.fromNullishOr(claimed.attempt)

      yield* asSource(
        board.mutate(plan('verify-export'), {
          objective,
          revision: 6,
          action: {
            _tag: 'Complete',
            task,
            attempt,
            result: 'Passed',
            evidence: 'Export test passed.',
          },
        }),
      )

      expect(yield* offers).toEqual([[7, 'Pending', source]])
    }),
  ))
