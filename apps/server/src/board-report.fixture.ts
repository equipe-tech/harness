import { ResponseId } from '@harness/contracts/ids'
import { Effect } from 'effect'
import type { Schema } from 'effect'

import { opened } from './board-dispatch.fixture.ts'
import { makeBoardReports, pendingBoardReports } from './board-reports.ts'
import { criteria } from './team-board.fixture.ts'
import { ended } from './thread-requests.events.fixture.ts'

export const decision = (report: string, revision = 5) => ({
  revision,
  generation: 1,
  assessment: 'Privateassessment',
  report,
})

export const readyReport = Effect.gen(function* () {
  const team = yield* opened
  const { objective, board, asSource, plan, store, source, sql } = team

  yield* asSource(
    board.planning(plan('guarantee'), {
      revision: 1,
      action: { _tag: 'Guarantee', criteria, tasks: [] },
    }),
  )

  yield* asSource(
    board.mutate(plan('create'), {
      objective,
      revision: 2,
      action: {
        _tag: 'Create',
        title: 'Build',
        expected: 'Build passes',
        needs: [],
        guaranteed: true,
      },
    }),
  )

  const claim = yield* asSource(
    board.mutate(plan('claim'), { objective, revision: 3, action: { _tag: 'Claim' } }),
  )

  const task = yield* Effect.fromNullishOr(claim.task)
  const attempt = yield* Effect.fromNullishOr(claim.attempt)

  yield* asSource(
    board.mutate(plan('build'), {
      objective,
      revision: 4,
      action: { _tag: 'Complete', task, attempt, result: 'Built', evidence: 'Build passed' },
    }),
  )

  const identity = plan('review')
  const { runId, toolCallId } = identity
  const responseId = ResponseId.make('review')

  const boundary = {
    _tag: 'ResponseEnded',
    decision: 'End',
    runId,
    responseId,
    model: 'stub',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    promptCharacters: 0,
  } as const

  const call = (args: Schema.Json) => ({
    _tag: 'ItemCompleted' as const,
    runId,
    responseId,
    item: { _tag: 'ToolCall' as const, name: 'review_board', toolCallId, arguments: args },
  })

  const review = (report: string, writer = board, revision = 5) =>
    asSource(writer.review(identity, decision(report, revision), boundary))

  const seal = Effect.fnUntraced(function* (report: string) {
    yield* store.append(source, call(decision(report)))

    yield* review(report)

    yield* store.append(source, ended(runId))

    const { execution, catalog } = yield* team.server()
    const deliver = yield* makeBoardReports(team.database, execution)
    const pending = yield* Effect.fromNullishOr((yield* pendingBoardReports(sql))[0])

    return { deliver: deliver(pending.deliveryId), catalog }
  })

  return { ...team, call, review, seal }
})
