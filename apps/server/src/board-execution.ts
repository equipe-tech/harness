import { invitationRun, planningOrigin } from '@harness/agent-loop/run-authority'
import type { PlanningOrigin } from '@harness/agent-loop/run-authority'
import type { ThreadStore } from '@harness/agent-loop/thread-store'
import type { ToolCallIdentity } from '@harness/agent-loop/tool-registry'
import { BoardError } from '@harness/contracts/board'
import type { RunId, ThreadId } from '@harness/contracts/ids'
import { Effect } from 'effect'
import type { Cause } from 'effect'
import { SqlError } from 'effect/sql'
import type { SqlClient } from 'effect/sql'

import { boardWork } from './board-settlement.ts'
import type { BoardActivity } from './board-settlement.ts'
import { jsonDigest } from './json-digest.ts'

export type BoardExecution = PlanningOrigin & {
  readonly threadId: ThreadId
  readonly runId: RunId
  readonly invitation?: NonNullable<ReturnType<typeof invitationRun>>
  readonly operation: string
  readonly sequence: number
  readonly work: (sql: SqlClient.SqlClient, since: number) => ReturnType<typeof boardWork>
}

export const boardWriterFailure = Effect.catchCauseIf(
  (cause: Cause.Cause<unknown>) =>
    cause.reasons.length > 0 &&
    cause.reasons.every((reason) => reason._tag === 'Die' && SqlError.isSqlError(reason.defect)),
  () => Effect.fail(new BoardError({ reason: 'Unavailable' })),
)

export const makeBoardExecution = (store: ThreadStore['Service'], activity: BoardActivity) =>
  Effect.fnUntraced(function* (
    identity: ToolCallIdentity,
  ): Effect.fn.Return<BoardExecution, BoardError> {
    const { threadId, runId, toolCallId, nested } = identity

    const events = yield* store
      .read(threadId)
      .pipe(Effect.mapError(() => new BoardError({ reason: 'Unavailable' })))

    const latest = events.at(-1)
    const origin = planningOrigin(events, threadId, runId)

    if (!latest || !origin || !activity.running.has(threadId)) {
      return yield* new BoardError({ reason: 'Denied' })
    }

    const invitation = origin.kind === 'Invitation' ? invitationRun(events, runId) : undefined

    return {
      ...origin,
      ...(invitation && { invitation }),
      threadId,
      runId,
      operation: jsonDigest([
        threadId,
        runId,
        toolCallId,
        ...(nested ? [nested.cellId, nested.line] : []),
      ]),
      sequence: latest.sequence,
      work: (sql, since) => boardWork(sql, activity, { threadId, events, since, call: identity }),
    }
  })
