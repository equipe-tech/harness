import { expect, test } from 'bun:test'

import type { BoardAction, BoardTaskId } from '@harness/contracts/board'
import { ResponseId } from '@harness/contracts/ids'
import type { RunId } from '@harness/contracts/ids'
import { Effect } from 'effect'

import { opened } from './board-dispatch.fixture.ts'
import { run, tagged } from './scenario.test-utils.ts'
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

const completed = Effect.fnUntraced(function* (count = 1, links = 0) {
  const room = yield* opened
  const { board, plan, asSource, objective } = room

  const mutate = (revision: number, action: BoardAction) =>
    asSource(board.mutate(plan('work-' + revision), { objective, revision, action }))

  let previous: BoardTaskId | undefined
  let revision = 1

  for (let i = 0; i < count; i++) {
    const created = yield* mutate(revision++, {
      _tag: 'Create',
      title: 'Verify import',
      expected: 'Test and review',
      needs: [],
    })

    const task = yield* Effect.fromNullishOr(created.task)

    if (previous && i <= links) {
      yield* mutate(revision++, { _tag: 'Link', task, needs: [previous] })
    }

    const claim = yield* mutate(revision++, { _tag: 'Claim', task })
    const attempt = yield* Effect.fromNullishOr(claim.attempt)

    yield* mutate(revision++, {
      _tag: 'Complete',
      task,
      attempt,
      result: 'Pass',
      evidence: 'Checked test and review.',
    })

    previous = task
  }

  return { ...room, revision }
})

const ready = Effect.fnUntraced(function* (count = 1, links = 0) {
  const room = yield* completed(count, links)
  const decision = { ...assessment, revision: room.revision }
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
      arguments: decision,
    },
  })

  const decide = (input = decision) => asSource(board.review(identity, input, boundary))

  return { ...room, identity, decide }
})

test('task completion offers review, not a seal; stale assignment, changed evidence and conflicting replay cannot deliver', () =>
  run(
    Effect.gen(function* () {
      const { board, objective, plan, decide, asSource, sql, source, store } = yield* ready()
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

test.each([31, 32, 33])(
  'the reviewer can seal once after %i journaled Board operations',
  (revision) =>
    run(
      Effect.gen(function* () {
        const { asSource, board, decide, plan, objective, sql, source, store } = yield* ready(
          10,
          revision - 31,
        )

        const read = asSource(board.read(plan('status'), objective))

        expect(yield* read).toMatchObject({ revision, review: { status: 'Ready' } })
        expect(yield* sql`SELECT count(*) FROM board_operations`.values).toEqual([[revision]])

        yield* decide()

        yield* decide()

        expect(yield* read).toMatchObject({ revision, review: { status: 'Sealed' } })
        expect(yield* sql`SELECT revision FROM board_reports`.values).toEqual([[revision]])

        expect(tagged(yield* store.read(source), 'ToolCallFinished')).toMatchObject([
          { toolCallId: 'judge', outcome: { _tag: 'Completed' } },
        ])
      }),
    ),
)

const retryReview = (trigger: string) =>
  run(
    Effect.gen(function* () {
      const { sql, decide, store, source, identity, objective } = yield* ready()
      const history = yield* store.read(source)

      const reviews =
        sql`SELECT receipt FROM board_operations WHERE json_extract(command,'$[0]')='Review'`.values

      const reports = sql`SELECT delivery_id, revision, text FROM board_reports`.values
      const operations = sql`SELECT count(*) FROM board_operations`.values

      const revisions = sql`
        SELECT b.revision, o.revision, r.sealed_revision
        FROM team_boards b JOIN board_objectives o USING(room)
        JOIN board_reviewers r ON r.objective=o.id
      `.values

      yield* sql.unsafe(`CREATE TRIGGER refuse_review BEFORE ${trigger}`)

      expect(yield* Effect.flip(decide())).toMatchObject({ reason: 'Unavailable' })
      expect(yield* store.read(source)).toEqual(history)
      expect(yield* revisions).toEqual([[4, 4, null]])
      expect(yield* operations).toEqual([[4]])
      expect(yield* reports).toEqual([])
      expect(yield* reviews).toEqual([])

      expect(yield* sql`SELECT * FROM board_report_receipts`).toEqual([])

      yield* sql`DROP TRIGGER refuse_review`

      const deliveryId = yield* Effect.fromNullishOr(yield* decide())
      const receipt = JSON.stringify({ objective, revision: 4 })

      expect(yield* decide()).toBeUndefined()

      expect((yield* store.read(source)).slice(history.length)).toMatchObject([
        { _tag: 'ToolCallStarted', toolCallId: 'judge', runId: identity.runId },
        {
          _tag: 'ToolCallFinished',
          toolCallId: 'judge',
          runId: identity.runId,
          outcome: { _tag: 'Completed', content: receipt },
        },
        { _tag: 'ResponseEnded', runId: identity.runId, responseId: 'assessment', decision: 'End' },
      ])

      expect(yield* revisions).toEqual([[5, 4, 4]])
      expect(yield* operations).toEqual([[5]])
      expect(yield* reports).toEqual([[deliveryId, 4, 'Import verified.']])
      expect(yield* reviews).toEqual([[receipt]])
    }),
  )

test('a failed review ResponseEnded rolls back the seal, outbox, journal and result before retry', () =>
  retryReview(`INSERT ON thread_events
    WHEN json_extract(NEW.payload,'$._tag')='ResponseEnded'
      AND json_extract(NEW.payload,'$.responseId')='assessment'
      AND EXISTS (SELECT 1 FROM board_reviewers WHERE sealed_revision=4)
      AND EXISTS (
        SELECT 1 FROM thread_events WHERE thread_id=NEW.thread_id
          AND sequence=NEW.sequence-1 AND json_extract(payload,'$._tag')='ToolCallFinished'
          AND json_extract(payload,'$.toolCallId')='judge'
          AND json_extract(payload,'$.outcome._tag')='Completed'
      )
    BEGIN SELECT RAISE(ABORT, 'Review boundary unavailable'); END`))

test.each([
  ['outbox abort', 'INSERT ON board_reports', "RAISE(ABORT, 'Outbox unavailable')"],
  ['missing outbox', 'INSERT ON board_reports', 'RAISE(IGNORE)'],
  ['missing receipt', 'INSERT ON board_operations', 'RAISE(IGNORE)'],
  ['missing revision', 'UPDATE OF revision ON team_boards', 'RAISE(IGNORE)'],
])(
  'a failed write (%s) rolls back seal, tool settlement and journal before a clean retry',
  (_, write, statement) =>
    retryReview(`${write}
      WHEN EXISTS (SELECT 1 FROM board_reviewers WHERE sealed_revision=4)
      BEGIN SELECT ${statement}; END`),
)

test('a read cannot attribute legacy evidence but a later revision keeps its real actor', () =>
  run(
    Effect.gen(function* () {
      const { source, store, sql, reopen, objective, asSource, plan, board } = yield* completed()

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
