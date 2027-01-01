import { runLifecycleTags } from '@harness/agent-loop/thread-status'

const summary = (field: 'evidence' | 'result' | 'reason') => `
  json_type(body,'$.state.${field}')='text'
  AND trim(json_extract(body,'$.state.${field}'),char(9,10,11,12,13,32,160))<>''`

const settledPlan = `
  SELECT 1 FROM board_tasks WHERE objective=o.id GROUP BY objective
  HAVING count(*) FILTER (WHERE json_extract(body,'$.state._tag')='Completed')>0
    AND count(*)=count(*) FILTER (WHERE owner IS NULL AND CASE json_extract(body,'$.state._tag')
      WHEN 'Completed' THEN ${summary('result')} AND ${summary('evidence')}
      WHEN 'Cancelled' THEN ${summary('reason')}
    END)`

const receipt = (row: 'p' | 'q') => `CASE WHEN json_valid(${row}.payload)
  THEN json_extract(${row}.payload,'$._tag') IN ('InputQueued','QuestionAnswered') END`

const lifecycle = (row: 'a' | 'e' | 'f') => `
  CASE WHEN json_valid(${row}.payload) THEN json_extract(${row}.payload,'$._tag') IN (
  ${runLifecycleTags.map((tag) => `'${tag}'`).join(', ')}
) ELSE 1 END`

const withdrawn = (input: string, sequence: string) => `
  SELECT 1 FROM thread_events e WHERE e.thread_id=i.thread_id AND e.sequence>${sequence}
    AND json_extract(e.payload,'$._tag')='InputWithdrawn' AND json_extract(e.payload,'$.inputId')=${input}`

const pendingFollowUp = `
  SELECT 1 FROM thread_events q WHERE q.thread_id=i.thread_id AND ${receipt('q')}
    AND q.sequence>d.target_sequence AND json_extract(q.payload,'$.origin.request')=i.input_id
    AND json_extract(q.payload,'$.origin.invitation')=i.objective
    AND json_extract(q.payload,'$.origin.thread')=i.source
    AND json_extract(q.payload,'$.origin.kind')='Request'
    AND json_type(q.payload,'$.background')='array'
    AND NOT EXISTS (SELECT 1 FROM board_runs b WHERE b.thread_id=i.thread_id
      AND b.input_id=json_extract(q.payload,'$.inputId') AND b.objective=i.objective)
    AND NOT EXISTS (${withdrawn("json_extract(q.payload,'$.inputId')", 'q.sequence')})`

const unresolvedStarts = `
  SELECT 1 FROM board_invitations i LEFT JOIN board_dispatches d USING(input_id)
  WHERE i.objective=o.id AND (
    (i.retired=0 AND NOT EXISTS (
      SELECT 1 FROM board_runs b WHERE b.thread_id=i.thread_id AND b.input_id=i.input_id AND b.objective=i.objective
    ) AND NOT EXISTS (
      SELECT 1 FROM thread_events e WHERE e.thread_id=i.source AND e.sequence>d.source_sequence
        AND json_extract(e.payload,'$._tag')='ThreadRequestClosed' AND json_extract(e.payload,'$.request')=i.input_id
    ) AND NOT EXISTS (${withdrawn('i.input_id', 'd.target_sequence')}))
    OR EXISTS (${pendingFollowUp})
  )`

const boardStep = (row: 'step' | 'n') => `(
  json_extract(${row}.payload,'$.runId')=b.run_id
    AND (json_extract(${row}.payload,'$._tag') IN ('InputAccepted','ItemCompleted','QuestionAsked','QuestionAnswered',
      'ResponseEnded','ResponseRetryScheduled','RunCancelled','RunEnded','RunPaused')
      OR (json_extract(${row}.payload,'$._tag') IN ('ToolCallStarted','ToolCallFinished')
        AND json_type(${row}.payload,'$.nested') IS NULL))
)`

const anotherPendingInput = `
  SELECT 1 FROM (
    SELECT json_extract(p.payload,'$.inputId') AS input_id,
      max(p.sequence) FILTER (WHERE p.sequence<note.sequence) AS sequence
    FROM thread_events p WHERE p.thread_id=note.thread_id
      AND ${receipt('p')} AND json_extract(p.payload,'$._tag')='InputQueued'
    GROUP BY json_extract(p.payload,'$.inputId')
  ) prior WHERE prior.sequence<>q.sequence AND NOT EXISTS (
    SELECT 1 FROM thread_events f WHERE f.thread_id=note.thread_id AND f.sequence BETWEEN prior.sequence+1 AND note.sequence-1
      AND json_extract(f.payload,'$._tag') IN ('InputAccepted','InputWithdrawn')
      AND json_extract(f.payload,'$.inputId')=prior.input_id
  )`

const continuations = `
  SELECT note.sequence,json_extract(note.payload,'$._tag') AS disposition,json_extract(note.payload,'$.inputId') AS input_id
  FROM thread_events note JOIN thread_events q ON q.thread_id=note.thread_id
    AND q.sequence BETWEEN a.sequence+1 AND note.sequence-1
  WHERE note.thread_id=b.thread_id AND note.sequence BETWEEN a.sequence+1 AND e.sequence
    AND ${receipt('q')} AND json_extract(q.payload,'$._tag')='InputQueued'
    AND json_extract(q.payload,'$.inputId')=json_extract(note.payload,'$.inputId')
    AND json_type(q.payload,'$.continuation')='true' AND json_extract(q.payload,'$.delivery')='Interrupt'
    AND json_extract(q.payload,'$.text')='' AND json_extract(q.payload,'$.attachments')='[]'
    AND json_extract(q.payload,'$.mentions')='[]' AND json_type(q.payload,'$.account') IS NULL
    AND json_type(q.payload,'$.origin') IS NULL AND json_type(q.payload,'$.background') IS NULL
    AND json_extract(q.payload,'$.inputId') NOT GLOB 'task:*'
    AND json_extract(q.payload,'$.inputId') NOT GLOB 'message:*'
    AND json_extract(q.payload,'$.inputId') NOT GLOB 'room:*'
    AND NOT EXISTS (
      SELECT 1 FROM thread_events n WHERE n.thread_id=note.thread_id AND n.sequence BETWEEN q.sequence+1 AND note.sequence-1
        AND (${boardStep('n')} OR json_extract(n.payload,'$._tag')='ProviderAccountChanged'
          OR (json_extract(n.payload,'$._tag')='InputWithdrawn'
            AND json_extract(n.payload,'$.inputId')=json_extract(note.payload,'$.inputId')))
    )
    AND NOT EXISTS (${anotherPendingInput})`

const failedAcceptance = `
  json_extract(step.payload,'$._tag')='RunPaused'
  AND json_extract(step.payload,'$.reason') IN ('ThreadStoreFailed','InvalidRequest','ProviderUnavailable')
  AND EXISTS (
    SELECT 1 FROM notes WHERE sequence=step.sequence-1 AND disposition='InputWithdrawn'
      AND input_id=json_extract(step.payload,'$.failedBoardNote')
  )`

const unreadWake = `
  SELECT step.sequence FROM thread_events step
  WHERE step.thread_id=e.thread_id AND step.sequence BETWEEN a.sequence+1 AND e.sequence-1
    AND ${boardStep('step')} AND NOT (${failedAcceptance})
  ORDER BY step.sequence DESC LIMIT 1`

const acceptedContinuation = `
  WITH notes AS NOT MATERIALIZED (${continuations})
  SELECT 1 FROM thread_events f
  JOIN board_waits w ON w.thread_id=f.thread_id AND w.run_id=b.run_id AND w.objective=b.objective
    AND w.tool_call_id=json_extract(f.payload,'$.toolCallId') AND w.sequence<f.sequence
  WHERE f.thread_id=e.thread_id AND f.sequence=(${unreadWake})
    AND json_extract(f.payload,'$._tag')='ToolCallFinished' AND json_extract(f.payload,'$.outcome._tag')='Completed'
    AND EXISTS (
      SELECT 1 FROM board_signals s WHERE s.operation=w.operation AND s.state='Consumed'
        AND s.objective=w.objective AND s.thread_id=w.thread_id AND w.until<>'Review'
      UNION ALL
      SELECT 1 FROM board_reviews s WHERE s.operation=w.operation AND s.state='Consumed'
        AND s.objective=w.objective AND s.reviewer=w.thread_id AND s.generation=w.generation AND w.until='Review'
    )
    AND EXISTS (SELECT 1 FROM notes WHERE sequence=e.sequence)`

const idle = `b.revoked=0 AND (b.thread_id=assignment.reviewer OR EXISTS (
  SELECT 1 FROM board_waits w WHERE w.thread_id=b.thread_id AND w.state='Waiting'
    AND w.objective=b.objective AND w.run_id=b.run_id AND w.settled=0 AND w.attempt IS NULL
))`

const needsSettlement = `b.objective=o.id AND NOT (
  b.revoked=1 AND NOT EXISTS (SELECT 1 FROM threads WHERE id=b.thread_id)
  AND EXISTS (SELECT 1 FROM board_review_departures d
    WHERE d.thread_id=b.thread_id AND d.run_id=b.run_id AND d.settled=1)
)`

const memberRuns = (deleting: boolean) => `
  SELECT b.thread_id,b.run_id,a.sequence AS first,
    (SELECT min(e.sequence) FROM thread_events e WHERE e.thread_id=b.thread_id AND e.sequence>a.sequence
      AND ${lifecycle('e')} AND json_extract(e.payload,'$.runId')=b.run_id AND (
        json_extract(e.payload,'$._tag') IN ('RunEnded','RunCancelled')
        OR (json_extract(e.payload,'$._tag')='InputAccepted' AND NOT EXISTS (${acceptedContinuation}))
        OR (json_extract(e.payload,'$._tag')='QuestionAnswered' AND json_type(e.payload,'$.teamQuestionSequence') IS NULL)
      )) AS stop,
    ${deleting ? '0' : idle} AS idle
  FROM board_runs b LEFT JOIN thread_events a ON a.thread_id=b.thread_id
    AND ${lifecycle('a')} AND json_extract(a.payload,'$._tag')='InputAccepted'
    AND json_extract(a.payload,'$.runId')=b.run_id AND json_extract(a.payload,'$.inputId')=b.input_id
  WHERE ${deleting ? 'b.thread_id=leaving.thread_id AND b.run_id=leaving.run_id' : needsSettlement}`

const workerEvent = (payload: 'payload' | 'f.payload') => `CASE WHEN json_valid(${payload}) THEN
  json_extract(${payload},'$._tag') IN ('TaskDelegated','WorkerMessaged') END`

const uniqueWorkerCall = `NOT EXISTS (
  SELECT 1 FROM thread_events f INDEXED BY board_review_worker_call
  WHERE f.thread_id=e.thread_id AND f.sequence<>e.sequence
    AND ${workerEvent('f.payload')} AND json_extract(f.payload,'$._tag')=json_extract(e.payload,'$._tag')
    AND json_extract(f.payload,'$.worker')=json_extract(e.payload,'$.worker')
    AND json_extract(f.payload,'$.toolCallId')=json_extract(e.payload,'$.toolCallId')
)`

const workerCalls = `
  SELECT m.thread_id,m.run_id,json_extract(e.payload,'$.worker') AS worker,
    CASE WHEN ${uniqueWorkerCall} THEN
      CASE json_extract(e.payload,'$._tag') WHEN 'TaskDelegated' THEN 'task:' ELSE 'message:' END
      || json_extract(e.payload,'$.toolCallId')
    END AS input_id
  FROM members m JOIN thread_events e ON e.thread_id=m.thread_id AND e.sequence>m.first
    AND e.sequence<coalesce(m.stop,9223372036854775807)
  WHERE ${lifecycle('e')} AND json_extract(e.payload,'$.runId')=m.run_id
    AND json_extract(e.payload,'$._tag') IN ('TaskDelegated','WorkerMessaged')`

const workerRuns = `
  SELECT c.worker,json_extract(t.payload,'$.runId'),t.sequence,
    (SELECT min(e.sequence) FROM thread_events e WHERE e.thread_id=c.worker AND e.sequence>t.sequence
      AND ${lifecycle('e')} AND json_extract(e.payload,'$.runId')=json_extract(t.payload,'$.runId')
      AND json_extract(e.payload,'$._tag') IN ('RunEnded','RunCancelled')),0
  FROM calls c LEFT JOIN thread_events submitted ON submitted.thread_id=c.worker AND submitted.sequence=(
    SELECT min(q.sequence) FROM thread_events q WHERE q.thread_id=c.worker AND ${receipt('q')}
    GROUP BY json_extract(q.payload,'$.inputId')
    HAVING json_extract(q.payload,'$.inputId')=c.input_id AND count(*)=1
  )
  LEFT JOIN thread_events t ON t.thread_id=c.worker AND t.sequence=(
    SELECT min(e.sequence) FROM thread_events e WHERE e.thread_id=c.worker AND e.sequence>=submitted.sequence
      AND json_extract(e.payload,'$.inputId')=c.input_id
      AND json_extract(e.payload,'$._tag') IN ('InputAccepted','QuestionAnswered','InputWithdrawn')
  )
  WHERE json_extract(t.payload,'$._tag') IS NOT 'InputWithdrawn'
    AND (submitted.sequence IS NOT NULL OR NOT EXISTS (
      SELECT 1 FROM board_worker_withdrawals w WHERE w.thread_id=c.thread_id AND w.run_id=c.run_id
        AND w.worker=c.worker AND w.input_id=c.input_id
    ))`

const pendingBackground = `
  SELECT 1 FROM background_waits w WHERE w.thread_id=r.thread_id AND w.run_id=r.run_id
    AND (r.stop IS NULL OR CASE WHEN w.watch IS NOT NULL THEN
      coalesce(json_extract(w.watch,'$.registeredAfter'),0)<r.stop
    ELSE NOT EXISTS (
      SELECT 1 FROM thread_events e WHERE e.thread_id=w.thread_id AND e.sequence>r.stop
        AND json_extract(e.payload,'$.runId')=w.run_id AND json_extract(e.payload,'$._tag')='CommandSessionOpened'
        AND json_extract(e.payload,'$.sessionId')=w.id
    ) END)`

const pendingEffects = `
  SELECT 1 FROM thread_events e WHERE e.thread_id=r.thread_id AND e.sequence>r.first
    AND e.sequence<coalesce(r.stop,9223372036854775807) AND json_extract(e.payload,'$.runId')=r.run_id
    AND CASE json_extract(e.payload,'$._tag')
      WHEN 'CommandSessionOpened' THEN (
        SELECT json_extract(f.payload,'$.reason') FROM thread_events f
        WHERE f.thread_id=e.thread_id AND f.sequence>e.sequence
          AND json_extract(f.payload,'$._tag')='CommandSessionClosed'
          AND json_extract(f.payload,'$.sessionId')=json_extract(e.payload,'$.sessionId')
        ORDER BY f.sequence LIMIT 1
      ) IS NOT 'Exited'
      WHEN 'TaskDelegated' THEN NOT EXISTS (
        SELECT 1 FROM thread_events f WHERE f.thread_id=e.thread_id AND f.sequence>e.sequence
          AND ${lifecycle('f')} AND json_extract(f.payload,'$._tag')='TaskFinished' AND json_extract(f.payload,'$.runId')=r.run_id
          AND json_extract(f.payload,'$.toolCallId')=json_extract(e.payload,'$.toolCallId')
      )
      WHEN 'ToolCallStarted' THEN (NOT r.idle OR json_type(e.payload,'$.nested') IS NOT NULL) AND NOT EXISTS (
        SELECT 1 FROM thread_events f WHERE f.thread_id=e.thread_id AND f.sequence>e.sequence
          AND json_extract(f.payload,'$._tag')='ToolCallFinished' AND json_extract(f.payload,'$.runId')=r.run_id
          AND json_extract(f.payload,'$.toolCallId')=json_extract(e.payload,'$.toolCallId')
          AND json_extract(f.payload,'$.nested.cellId') IS json_extract(e.payload,'$.nested.cellId')
          AND (json_type(e.payload,'$.nested') IS NULL
            OR json_extract(f.payload,'$.outcome._tag') NOT IN ('InterruptedByRestart','Cancelled')
            OR json_extract(e.payload,'$.nested.name')='read'
            OR (json_extract(e.payload,'$.nested.name')='background_command'
              AND json_extract(e.payload,'$.nested.arguments.action')='list'))
      )
      WHEN 'CellStarted' THEN NOT EXISTS (
        SELECT 1 FROM thread_events f WHERE f.thread_id=e.thread_id AND f.sequence>e.sequence
          AND json_extract(f.payload,'$._tag')='CellEnded' AND json_extract(f.payload,'$.runId')=r.run_id
          AND json_extract(f.payload,'$.cellId')=json_extract(e.payload,'$.cellId')
          AND json_extract(f.payload,'$.workerShutdown') IS NOT 'Abandoned'
      )
      WHEN 'CellEnded' THEN json_extract(e.payload,'$.status')<>'InterruptedByRestart' AND NOT EXISTS (
        SELECT 1 FROM thread_events f WHERE f.thread_id=e.thread_id AND f.sequence>e.sequence
          AND json_extract(f.payload,'$._tag')='ToolCallFinished' AND json_extract(f.payload,'$.runId')=r.run_id
          AND json_extract(f.payload,'$.cellDelivery.cellId')=json_extract(e.payload,'$.cellId')
          AND json_extract(f.payload,'$.cellDelivery.status')='Collected'
      )
      WHEN 'CellOutputLost' THEN 1
    END`

const unsettledRuns = (deleting: boolean) => `
  WITH members AS MATERIALIZED (${memberRuns(deleting)}),
    calls AS MATERIALIZED (${workerCalls}),
    runs AS (SELECT * FROM members UNION ALL ${workerRuns})
  SELECT 1 FROM runs r WHERE r.first IS NULL OR (r.stop IS NULL AND NOT r.idle)
    OR EXISTS (${pendingBackground}) OR EXISTS (${pendingEffects})`

const departing = `SELECT r.thread_id FROM board_reservations r
  WHERE r.action='Delete' AND r.thread_id=(
    SELECT coalesce(coordinator,id) FROM threads WHERE id=OLD.thread_id
  ) AND EXISTS (SELECT 1 FROM board_runs WHERE thread_id=r.thread_id)
    AND NOT EXISTS (SELECT 1 FROM board_review_departures WHERE thread_id=r.thread_id)`

export const boardReviewDispositions = [
  `CREATE INDEX IF NOT EXISTS board_review_worker_call ON thread_events(
    thread_id,json_extract(payload,'$._tag'),json_extract(payload,'$.worker'),json_extract(payload,'$.toolCallId')
  ) WHERE ${workerEvent('payload')}`,
  `CREATE TABLE IF NOT EXISTS board_review_departures (
    thread_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    settled INTEGER NOT NULL CHECK(settled IN (0,1)),
    PRIMARY KEY(thread_id,run_id),
    FOREIGN KEY(thread_id,run_id) REFERENCES board_runs(thread_id,run_id)
  ) STRICT, WITHOUT ROWID`,
  `CREATE TRIGGER IF NOT EXISTS board_review_departure BEFORE DELETE ON thread_events
    WHEN EXISTS (${departing})
    BEGIN
      INSERT INTO board_review_departures(thread_id,run_id,settled)
      SELECT leaving.thread_id,leaving.run_id,NOT EXISTS (${unsettledRuns(true)})
        AND NOT EXISTS (
          SELECT 1 FROM board_invitations i JOIN board_dispatches d USING(input_id)
          WHERE i.thread_id=leaving.thread_id AND i.objective=leaving.objective AND EXISTS (${pendingFollowUp})
        )
      FROM board_runs leaving WHERE leaving.thread_id=(${departing});
    END`,
] as const

export const boardReviewReadiness = `CREATE VIEW IF NOT EXISTS board_review_ready AS
  SELECT o.id AS objective,o.revision,assignment.reviewer,assignment.generation,o.room
  FROM board_objectives o JOIN board_reviewers assignment ON assignment.objective=o.id
  JOIN room_members reviewer ON reviewer.room=o.room AND reviewer.thread_id=assignment.reviewer
  WHERE o.paused=0 AND assignment.sealed_revision IS NULL
    AND EXISTS (${settledPlan})
    AND NOT EXISTS (SELECT 1 FROM board_pending_signals WHERE objective=o.id)
    AND NOT EXISTS (${unresolvedStarts})
    AND NOT EXISTS (${unsettledRuns(false)})`
