import { heldWaitsSql } from '@harness/agent-loop/background-waits'
import { startsQueuedInput } from '@harness/agent-loop/outcome-wakes'
import { runLifecycleTags } from '@harness/agent-loop/thread-status'

const lifecycle = `CASE WHEN json_valid(e.payload) THEN json_extract(e.payload,'$._tag') IN (
  ${runLifecycleTags.map((tag) => `'${tag}'`).join(', ')}
) ELSE 1 END`

export const stoppedTasksView = `CREATE VIEW IF NOT EXISTS board_stopped_tasks AS
  SELECT t.id AS task,t.objective,t.owner,stop.sequence
  FROM board_tasks t JOIN thread_events stop ON stop.thread_id=t.owner AND stop.sequence=(
    SELECT max(e.sequence) FROM thread_events e WHERE e.thread_id=t.owner AND ${lifecycle}
  )
  WHERE t.finished IS NULL
    AND json_extract(stop.payload,'$._tag') IN ('RunEnded','RunPaused','RunCancelled')
    AND EXISTS (SELECT 1 FROM threads WHERE id=t.owner)
    AND NOT (json_extract(stop.payload,'$._tag')='RunPaused' AND EXISTS (
      SELECT 1 FROM thread_events e WHERE e.thread_id=t.owner AND e.sequence>stop.sequence
        AND json_extract(e.payload,'$._tag') IN (
          'ToolCallStarted','ItemCompleted','RoomPostsRead','ThreadNoticeRead','ProviderAccountBound',
          'InstructionsLoaded','HistoryCompacted'
        )
        AND json_extract(e.payload,'$.runId')=json_extract(stop.payload,'$.runId')
    ))
    AND ${heldWaitsSql('t.owner')} IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM thread_quota_resumes
      WHERE thread_id=t.owner AND json_extract(job,'$.stopSequence')=stop.sequence
    )
    AND NOT ${startsQueuedInput('t.owner')}
  UNION ALL SELECT t.id,t.objective,t.owner,0 FROM board_tasks t
  WHERE t.finished IS NULL AND t.owner IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM threads WHERE id=t.owner)`
