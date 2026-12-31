import { lifecycleEvent, receiptEvent } from '@harness/agent-loop/thread-store'
import type { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

type AgentDecisionCall = {
  readonly thread: ThreadId
  readonly runId: RunId
  readonly toolCallId: ToolCallId
}

export type AgentDecisionReceipt = AgentDecisionCall & {
  readonly project: string
  readonly version: string
  readonly sequence: number
  readonly revision: number
}

export type RunEnd = Extract<ThreadEvent, { _tag: 'RunEnded' }>

const lastRevision = (sql: SqlClient.SqlClient, thread: ThreadId) =>
  sql`COALESCE((SELECT revision FROM thread_history_revisions WHERE thread_id=${thread}),0)`

const redactedCall = (sql: SqlClient.SqlClient, { runId, toolCallId }: AgentDecisionCall) => sql`
  json_extract(payload,'$._tag')='ItemCompleted' AND json_extract(payload,'$.runId')=${runId}
  AND json_extract(payload,'$.item._tag')='ToolCall' AND json_extract(payload,'$.item.name')='decide'
  AND json_extract(payload,'$.item.toolCallId')=${toolCallId}
  AND json_type(payload,'$.item.arguments')='object'
  AND json_extract(payload,'$.item.arguments')='{}'
`

const runStopped = (sql: SqlClient.SqlClient) =>
  sql`json_extract(payload,'$._tag') IN ('RunEnded','RunCancelled','RunPaused')`

export const findAgentCall = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  call: AgentDecisionCall,
  since: number,
) {
  const { thread } = call

  const [row] = yield* sql<{ sequence: number; revision: number }>`
    SELECT sequence, ${lastRevision(sql, thread)} AS revision
    FROM thread_events
    WHERE thread_id=${thread} AND recorded_at >= ${since} AND ${redactedCall(sql, call)}
      AND sequence > COALESCE((
        SELECT MAX(sequence) FROM thread_events
        WHERE thread_id=${thread} AND ${lifecycleEvent(sql)} AND ${runStopped(sql)}
      ),0)
      AND sequence > COALESCE((
        SELECT MAX(sequence) FROM thread_events
        WHERE thread_id=${thread} AND ${receiptEvent(sql)}
          AND json_type(payload,'$.continuation') IS NULL
          AND json_type(payload,'$.background') IS NULL
          AND json_type(payload,'$.origin') IS NULL
      ),0)
    ORDER BY sequence DESC LIMIT 1`

  return row
})

type TurnStep = {
  readonly tag: string
  readonly run: RunId
  readonly automatic: number
  readonly waiting: number
}

const acceptsAutomaticInput = (step: TurnStep, current: RunId | undefined) =>
  step.tag === 'InputAccepted' && step.automatic && (!current || step.run === current)

const sameTurn = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  { thread, sequence, runId }: AgentDecisionReceipt,
  end: RunEnd,
) {
  const steps = yield* sql<TurnStep>`
    WITH inputs AS (
      SELECT sequence, json_extract(payload,'$.inputId') AS id,
        (json_type(payload,'$.continuation') IS NOT NULL OR json_type(payload,'$.background') IS NOT NULL
          OR json_type(payload,'$.origin') IS NOT NULL) AS automatic
      FROM thread_events WHERE thread_id=${thread} AND sequence>${sequence} AND sequence<${end.sequence}
        AND ${receiptEvent(sql)} AND json_extract(payload,'$._tag')='InputQueued'
    )
    SELECT json_extract(payload,'$._tag') AS tag, json_extract(payload,'$.runId') AS run,
      COALESCE((SELECT automatic FROM inputs WHERE id=json_extract(e.payload,'$.inputId')
        AND sequence<=e.sequence ORDER BY sequence DESC LIMIT 1),0) AS automatic,
      (json_type(payload,'$.waits')='array' AND json_type(payload,'$.failure') IS NULL) AS waiting
    FROM thread_events e WHERE thread_id=${thread} AND sequence>${sequence} AND sequence<${end.sequence}
      AND json_extract(payload,'$._tag') IN ('InputQueued','InputAccepted','QuestionAnswered','RunEnded','RunPaused','RunCancelled')
    ORDER BY sequence`

  let current: RunId | undefined = runId

  for (const step of steps) {
    if (step.tag === 'RunEnded' && step.waiting && step.run === current) {
      current = undefined
    } else if (acceptsAutomaticInput(step, current)) {
      current = step.run
    } else if (step.tag !== 'InputQueued' || !step.automatic) {
      return false
    }
  }

  return current === end.runId
})

export const proposedByAgent = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  thread: ThreadId,
  after: number,
  end: RunEnd,
) {
  const [call] = yield* sql`
    SELECT 1 FROM thread_events c
    WHERE c.thread_id=${thread} AND c.sequence>${after} AND c.sequence<${end.sequence}
      AND json_extract(c.payload,'$._tag')='ItemCompleted'
      AND json_extract(c.payload,'$.item._tag')='ToolCall'
      AND json_extract(c.payload,'$.item.name')='decide'
      AND EXISTS (
        SELECT 1 FROM thread_events f WHERE f.thread_id=c.thread_id
          AND f.sequence>c.sequence AND f.sequence<${end.sequence}
          AND json_extract(f.payload,'$._tag')='ToolCallFinished'
          AND json_extract(f.payload,'$.runId')=json_extract(c.payload,'$.runId')
          AND json_extract(f.payload,'$.toolCallId')=json_extract(c.payload,'$.item.toolCallId')
          AND json_extract(f.payload,'$.outcome._tag')='Completed'
      ) LIMIT 1`

  return call !== undefined
})

export const agentSource = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  draft: AgentDecisionReceipt,
  end: RunEnd,
) {
  const { thread, runId, toolCallId, revision, sequence } = draft

  if (!(yield* sameTurn(sql, draft, end))) {
    return undefined
  }

  const [result] = yield* sql<{ sequence: number }>`
    WITH last AS (
      SELECT sequence, recorded_at, payload FROM thread_events
      WHERE thread_id=${thread} ORDER BY sequence DESC LIMIT 1
    ), finished AS (
      SELECT sequence, payload FROM thread_events
      WHERE thread_id=${thread} AND sequence>${sequence} AND sequence<${end.sequence}
        AND json_extract(payload,'$._tag')='ToolCallFinished'
        AND json_extract(payload,'$.runId')=${runId} AND json_extract(payload,'$.toolCallId')=${toolCallId}
        AND json_type(payload,'$.nested') IS NULL
      ORDER BY sequence DESC LIMIT 1
    )
    SELECT sequence FROM finished
    WHERE json_extract(payload,'$.outcome._tag')='Completed'
      AND ${lastRevision(sql, thread)}=${revision}
      AND EXISTS (
        SELECT 1 FROM last WHERE sequence=${end.sequence} AND recorded_at IS ${end.recordedAt}
          AND json_extract(payload,'$._tag')='RunEnded' AND json_extract(payload,'$.runId')=${end.runId}
          AND json_type(payload,'$.failure') IS NULL AND json_type(payload,'$.waits') IS NULL
      )`

  return result && { thread, sequence: result.sequence, revision }
})
