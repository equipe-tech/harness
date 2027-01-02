import { ResponseId } from '@harness/contracts/ids'
import { Effect } from 'effect'
import type { Schema } from 'effect'

import { opened } from './board-dispatch.fixture.ts'
import { makeBoardReports, pendingBoardReports } from './board-reports.ts'
import { criteria } from './team-board.fixture.ts'
import { ended } from './thread-requests.events.fixture.ts'

export const decision = (report: string, version = 4) => ({
  version,
  assessment: 'Privateassessment',
  report,
})

export const readyReport = Effect.gen(function* () {
  const team = yield* opened
  const { board, asSource, plan, store, source, sql } = team

  yield* asSource(
    board.planning(plan('guarantee'), {
      action: { _tag: 'Guarantee', criteria, tasks: [] },
    }),
  )

  yield* asSource(
    board.mutate(plan('create'), {
      action: {
        _tag: 'Create',
        tasks: [{ title: 'Build', expected: 'Build passes', needs: [], guaranteed: true }],
      },
    }),
  )

  const claim = yield* asSource(board.mutate(plan('claim'), { action: { _tag: 'Claim' } }))

  const task = yield* Effect.fromNullishOr(claim.task)
  const attempt = yield* Effect.fromNullishOr(claim.attempt)

  yield* asSource(
    board.mutate(plan('build'), {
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

  const review = (report: string, writer = board) =>
    asSource(writer.review(identity, decision(report), boundary))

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
