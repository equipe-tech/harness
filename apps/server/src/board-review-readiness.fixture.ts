import { ResponseId } from '@harness/contracts/ids'
import type { RunId } from '@harness/contracts/ids'
import { Effect } from 'effect'

import { dispatched } from './board-dispatch.fixture.ts'
import type { opened } from './board-dispatch.fixture.ts'

type Team = Effect.Success<typeof opened>

export const boundary = (runId: RunId, decision: 'End' | 'Continue') => ({
  _tag: 'ResponseEnded' as const,
  runId,
  responseId: ResponseId.make('result'),
  decision,
  model: 'stub',
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  promptCharacters: 0,
})

export const create = { _tag: 'Create', title: 'Build', expected: 'Artifact', needs: [] } as const

export const readiness = ({ sql, objective }: Team) =>
  sql`SELECT revision,reviewer,generation,room FROM board_review_ready WHERE objective=${objective}`

export const finishTask = Effect.fnUntraced(function* (team: Team, revision: number = 2) {
  const { board, plan, asSource, objective } = team

  yield* asSource(board.mutate(plan('create'), { objective, revision, action: create }))

  const claimed = yield* asSource(
    board.mutate(plan('claim'), { objective, revision: revision + 1, action: { _tag: 'Claim' } }),
  )

  const task = yield* Effect.fromNullishOr(claimed.task)
  const attempt = yield* Effect.fromNullishOr(claimed.attempt)

  const action = {
    _tag: 'Complete',
    task,
    attempt,
    result: 'Built',
    evidence: 'Build passed',
  } as const

  yield* asSource(board.mutate(plan('finish'), { objective, revision: revision + 2, action }))

  return task
})

export const waitingPeer = Effect.gen(function* () {
  const team = yield* dispatched
  const { store, target, receipt, accepted } = team
  const ready = readiness(team)

  yield* finishTask(team)

  yield* store.appendBatch(target, [receipt, accepted])

  return { ...team, ready }
})
