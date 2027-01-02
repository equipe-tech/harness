import { heldWaitsSql } from '@harness/agent-loop/background-waits'
import { startsQueuedInput } from '@harness/agent-loop/outcome-wakes'
import { cancelledByUser, savedLifecycle } from '@harness/agent-loop/thread-event-filters'
import type { BoardTaskId, ObjectiveId } from '@harness/contracts/board'
import type { BoardStop } from '@harness/contracts/board-view'
import { Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

export const resumedAfterPause = (stop: string) => `EXISTS (
      SELECT 1 FROM thread_events e WHERE e.thread_id=${stop}.thread_id AND e.sequence>${stop}.sequence
        AND json_extract(e.payload,'$._tag') IN (
          'ToolCallStarted','ItemCompleted','RoomPostsRead','ThreadNoticeRead','ProviderAccountBound',
          'InstructionsLoaded','HistoryCompacted'
        )
        AND json_type(e.payload,'$.nested') IS NULL
        AND json_extract(e.payload,'$.runId')=json_extract(${stop}.payload,'$.runId')
    )`

export const stoppedTasksView = [
  'DROP VIEW IF EXISTS board_stopped_tasks',
  `CREATE VIEW board_stopped_tasks AS
  SELECT t.id AS task,t.objective,t.owner,stop.sequence,
    CASE WHEN ${cancelledByUser('stop.payload')} THEN 'ByUser' ELSE 'Unexpected' END AS stop
  FROM board_tasks t JOIN thread_events stop ON stop.thread_id=t.owner AND stop.sequence=(
    SELECT max(sequence) FROM thread_events WHERE thread_id=t.owner AND ${savedLifecycle}
  )
  WHERE t.finished IS NULL
    AND json_extract(stop.payload,'$._tag') IN ('RunEnded','RunPaused','RunCancelled')
    AND EXISTS (SELECT 1 FROM threads WHERE id=t.owner)
    AND json_type(stop.payload,'$.teamLimit') IS NULL
    AND NOT (json_extract(stop.payload,'$._tag')='RunPaused' AND ${resumedAfterPause('stop')})
    AND ${heldWaitsSql('t.owner')} IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM thread_quota_resumes
      WHERE thread_id=t.owner AND json_extract(job,'$.stopSequence')=stop.sequence
    )
    AND NOT ${startsQueuedInput('t.owner')}
  UNION ALL SELECT t.id,t.objective,t.owner,0,'Unexpected' FROM board_tasks t
  WHERE t.finished IS NULL AND t.owner IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM threads WHERE id=t.owner)`,
]

export const stoppedTasks = (sql: SqlClient.SqlClient, objectives: ReadonlyArray<ObjectiveId>) =>
  Effect.map(
    sql<{ readonly task: BoardTaskId; readonly stop: BoardStop }>`
      SELECT task, stop FROM board_stopped_tasks WHERE objective IN ${sql.in(objectives)}
    `,
    (rows): ReadonlyMap<BoardTaskId, BoardStop> =>
      new Map(rows.map(({ task, stop }) => [task, stop])),
  )
