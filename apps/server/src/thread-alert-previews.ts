import { reviewBoardName } from '@harness/agent-loop/thread-coordination'
import { lifecycleEvent } from '@harness/agent-loop/thread-store'
import { ThreadAlertPreview, ThreadAlertPreviewKeys } from '@harness/contracts/workspace-rpc'
import type { SqlClient, Statement } from 'effect/sql'
import { SqlSchema } from 'effect/sql'

const finalResponse = (sql: SqlClient.SqlClient) => {
  const boundary = sql`
    SELECT sequence FROM thread_events
    WHERE thread_id = cause.thread_id AND sequence < response.sequence
      AND json_extract(payload, '$._tag') IN (
        'InputAccepted', 'ResponseEnded', 'ResponseRetryScheduled', 'RunEnded', 'RunCancelled', 'RunPaused'
      )
    ORDER BY sequence DESC LIMIT 1
  `

  const assistantText = sql`
    SELECT group_concat(json_extract(item.payload, '$.item.text'), char(10) ORDER BY item.sequence)
    FROM thread_events item
    WHERE item.thread_id = cause.thread_id AND item.sequence < response.sequence
      AND item.sequence > COALESCE((${boundary}), 0)
      AND json_extract(item.payload, '$._tag') = 'ItemCompleted'
      AND json_extract(item.payload, '$.runId') = json_extract(cause.payload, '$.runId')
      AND json_extract(item.payload, '$.responseId') = json_extract(response.payload, '$.responseId')
      AND json_extract(item.payload, '$.item._tag') = 'AssistantText'
      AND json_type(item.payload, '$.item.text') = 'text'
  `

  return sql`
    SELECT CASE WHEN json_extract(response.payload, '$._tag') = 'ResponseEnded'
      AND json_extract(response.payload, '$.runId') = json_extract(cause.payload, '$.runId')
      AND (json_type(response.payload, '$.decision') IS NULL
        OR json_extract(response.payload, '$.decision') = 'End')
      THEN (${assistantText}) END
    FROM thread_events response
    WHERE response.thread_id = cause.thread_id AND response.sequence < cause.sequence
      AND json_extract(response.payload, '$._tag') IN (
        'ResponseEnded', 'ItemCompleted', 'ResponseRetryScheduled', 'InputAccepted',
        'RunEnded', 'RunCancelled', 'RunPaused'
      )
    ORDER BY response.sequence DESC LIMIT 1
  `
}

const submittedReport = (sql: SqlClient.SqlClient) => {
  const toolName = sql`
    SELECT json_extract(item.payload, '$.item.name') FROM thread_events item
    WHERE item.thread_id = call.thread_id AND item.sequence < call.sequence
      AND json_extract(item.payload, '$._tag') = 'ItemCompleted'
      AND json_extract(item.payload, '$.item.toolCallId') = json_extract(call.payload, '$.toolCallId')
    ORDER BY item.sequence DESC LIMIT 1
  `

  const review = sql`
    SELECT call.sequence, CASE
      WHEN json_extract(call.payload, '$.runId') = json_extract(cause.payload, '$.runId')
        AND json_type(call.payload, '$.nested') IS NULL
        AND json_extract(call.payload, '$.outcome._tag') = 'Completed'
        AND json_valid(json_extract(call.payload, '$.outcome.content'))
      THEN CASE
        WHEN json_type(json_extract(call.payload, '$.outcome.content'), '$.objective') = 'text'
        THEN CASE WHEN (${toolName}) = ${reviewBoardName}
          THEN json_extract(call.payload, '$.outcome.content') END
      END
    END AS receipt
    FROM thread_events call
    WHERE call.thread_id = cause.thread_id AND call.sequence < cause.sequence
      AND json_extract(call.payload, '$._tag') = 'ToolCallFinished'
    ORDER BY call.sequence DESC LIMIT 1
  `

  return sql`
    SELECT json_extract(report.payload, '$.text') FROM (${review}) review
    CROSS JOIN thread_events report
      ON report.thread_id = cause.thread_id AND report.sequence > review.sequence
    WHERE review.receipt IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM thread_events input
        WHERE input.thread_id = cause.thread_id
          AND input.sequence > review.sequence AND input.sequence < cause.sequence
          AND json_extract(input.payload, '$._tag') = 'InputAccepted'
      )
      AND json_extract(report.payload, '$._tag') = 'BoardReportDelivered'
      AND json_extract(report.payload, '$.objective') = json_extract(review.receipt, '$.objective')
      AND json_extract(report.payload, '$.revision') = json_extract(review.receipt, '$.revision')
    ORDER BY report.sequence LIMIT 1
  `
}

export const threadAlertPreviews = (
  sql: SqlClient.SqlClient,
  eligible: Statement.Fragment,
  lifecycleTable: Statement.Fragment,
) =>
  SqlSchema.findAll({
    Request: ThreadAlertPreviewKeys,
    Result: ThreadAlertPreview,
    execute: (keys) => sql`
      WITH requested AS (
        SELECT key, json_extract(value, '$.id') AS id, json_extract(value, '$.kind') AS kind,
          json_extract(value, '$.sequence') AS sequence
        FROM json_each(${JSON.stringify(keys)})
      )
      SELECT t.id, requested.kind, cause.sequence,
        CASE requested.kind
          WHEN 'Waiting' THEN CASE
            WHEN json_type(cause.payload, '$.questions[0].question') = 'text'
              THEN json_extract(cause.payload, '$.questions[0].question')
            WHEN json_type(cause.payload, '$.questions') IS NULL AND json_type(cause.payload, '$.question') = 'text'
              THEN json_extract(cause.payload, '$.question')
          END
          WHEN 'Done' THEN COALESCE((${submittedReport(sql)}), (${finalResponse(sql)}))
        END AS text
      FROM requested
      CROSS JOIN threads t ON t.id = requested.id
      CROSS JOIN thread_events cause ON cause.thread_id = t.id AND cause.sequence = requested.sequence
      WHERE ${eligible}
        AND json_valid(cause.payload)
        AND json_type(cause.payload, '$.runId') = 'text'
        AND (
          (requested.kind = 'Waiting' AND json_extract(cause.payload, '$._tag') = 'QuestionAsked')
          OR (requested.kind = 'Done' AND json_extract(cause.payload, '$._tag') = 'RunEnded'
            AND json_type(cause.payload, '$.failure') IS NULL)
        )
        AND NOT EXISTS (
          SELECT 1 FROM ${lifecycleTable}
          WHERE thread_id = t.id AND sequence > cause.sequence AND ${lifecycleEvent(sql)}
            AND (requested.kind = 'Done' OR NOT json_valid(payload)
              OR json_extract(payload, '$.runId') IS NOT json_extract(cause.payload, '$.runId')
              OR json_extract(payload, '$._tag') IN ('RunEnded', 'RunCancelled', 'QuestionAnswered', 'QuestionAsked'))
        )
      ORDER BY requested.key
    `,
  })
