import { heldWaitsSql } from '@harness/agent-loop/background-waits'
import { savedAccepted } from '@harness/agent-loop/thread-event-filters'
import { runLifecycleTags } from '@harness/agent-loop/thread-status'

const lifecycle = `CASE WHEN json_valid(e.payload) THEN json_extract(e.payload,'$._tag') IN (
  ${runLifecycleTags.map((tag) => `'${tag}'`).join(', ')}
) ELSE 1 END`

const queued = `
  SELECT 1 FROM thread_events q INDEXED BY thread_events_input_receipt WHERE q.thread_id=t.owner AND q.sequence>COALESCE((
    SELECT e.sequence FROM thread_events e INDEXED BY thread_events_accepted_run
    WHERE e.thread_id=t.owner AND ${savedAccepted.replaceAll('payload', 'e.payload')}
      AND json_extract(e.payload,'$.runId')=json_extract(stop.payload,'$.runId')
    ORDER BY e.sequence LIMIT 1
  ),0)
    AND CASE WHEN json_valid(q.payload) THEN json_extract(q.payload,'$._tag') IN ('InputQueued','QuestionAnswered') END
    AND json_extract(q.payload,'$._tag')='InputQueued' AND NOT EXISTS (
      SELECT 1 FROM thread_events a WHERE a.thread_id=q.thread_id AND a.sequence>q.sequence
        AND json_extract(a.payload,'$._tag') IN ('InputAccepted','InputWithdrawn')
        AND json_extract(a.payload,'$.inputId')=json_extract(q.payload,'$.inputId')
    )`

export const stoppedTasksView = `CREATE VIEW IF NOT EXISTS board_stopped_tasks AS
  SELECT t.id AS task,t.objective,t.owner,stop.sequence
  FROM board_tasks t JOIN thread_events stop ON stop.thread_id=t.owner AND stop.sequence=(
    SELECT max(e.sequence) FROM thread_events e WHERE e.thread_id=t.owner AND ${lifecycle}
  )
  WHERE json_extract(stop.payload,'$._tag') IN ('RunEnded','RunPaused','RunCancelled')
    AND EXISTS (SELECT 1 FROM threads WHERE id=t.owner)
    AND NOT EXISTS (
      SELECT 1 FROM thread_events e WHERE e.thread_id=t.owner AND e.sequence>stop.sequence
        AND json_extract(e.payload,'$._tag') IN ('ToolCallStarted','ItemCompleted')
        AND json_extract(e.payload,'$.runId')=json_extract(stop.payload,'$.runId')
    )
    AND ${heldWaitsSql('t.owner')} IS NULL
    AND NOT EXISTS (SELECT 1 FROM thread_quota_resumes WHERE thread_id=t.owner)
    AND NOT EXISTS (${queued})
  UNION ALL SELECT t.id,t.objective,t.owner,0 FROM board_tasks t
  WHERE t.owner IS NOT NULL AND NOT EXISTS (SELECT 1 FROM threads WHERE id=t.owner)`
