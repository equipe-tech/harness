import { Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

import { dispatchSchema } from './board-dispatch.ts'
import { installBoardMembership } from './board-membership.ts'
import { boardReportSchema } from './board-reports.ts'
import { boardReviewDispositions, boardReviewReadiness } from './board-review-readiness.ts'
import { boardReviewSignals } from './board-review-signals.ts'
import { installBoardWaits } from './board-wait-schema.ts'

const tables = [
  `CREATE TABLE IF NOT EXISTS team_boards (
    room TEXT PRIMARY KEY NOT NULL REFERENCES rooms(id),
    project TEXT NOT NULL,
    group_id TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision >= 0),
    UNIQUE (group_id)
  ) STRICT, WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS board_objectives (
    id TEXT PRIMARY KEY NOT NULL,
    room TEXT NOT NULL REFERENCES team_boards(room),
    origin TEXT NOT NULL,
    input_id TEXT NOT NULL,
    goal TEXT NOT NULL,
    criteria TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision >= 0),
    paused INTEGER NOT NULL CHECK (paused IN (0, 1)),
    UNIQUE (origin, input_id)
  ) STRICT, WITHOUT ROWID`,
  'CREATE INDEX IF NOT EXISTS board_objective_room ON board_objectives(room)',
  `CREATE TABLE IF NOT EXISTS board_runs (
    thread_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    objective TEXT NOT NULL REFERENCES board_objectives(id),
    input_id TEXT NOT NULL,
    revoked INTEGER NOT NULL CHECK (revoked IN (0, 1)),
    PRIMARY KEY (thread_id, run_id),
    UNIQUE (thread_id, input_id)
  ) STRICT, WITHOUT ROWID`,
  'CREATE INDEX IF NOT EXISTS board_run_objective ON board_runs(objective)',
  `CREATE TABLE IF NOT EXISTS board_reviewers (
    objective TEXT PRIMARY KEY NOT NULL REFERENCES board_objectives(id),
    reviewer TEXT,
    generation INTEGER NOT NULL CHECK(generation>=1),
    cause TEXT,
    cause_at INTEGER,
    manual_revision INTEGER,
    sealed_revision INTEGER CHECK(sealed_revision>0)
  ) STRICT, WITHOUT ROWID`,
  `CREATE TRIGGER IF NOT EXISTS board_first_reviewer AFTER INSERT ON board_objectives
  BEGIN
    INSERT INTO board_reviewers(objective,reviewer,generation)
      VALUES(NEW.id,CASE WHEN NEW.paused=0 THEN NEW.origin END,1);
  END`,
  `INSERT INTO board_reviewers(objective,reviewer,generation)
    SELECT id,CASE WHEN paused=0 THEN origin END,1 FROM board_objectives o
    WHERE NOT EXISTS(SELECT 1 FROM board_reviewers r WHERE r.objective=o.id)`,
  `CREATE TABLE IF NOT EXISTS board_invitations (
    input_id TEXT PRIMARY KEY NOT NULL,
    objective TEXT NOT NULL REFERENCES board_objectives(id),
    thread_id TEXT NOT NULL,
    source TEXT NOT NULL,
    retired INTEGER NOT NULL CHECK (retired IN (0, 1))
  ) STRICT, WITHOUT ROWID`,
  'CREATE INDEX IF NOT EXISTS board_invitation_objective ON board_invitations(objective)',
  `CREATE TABLE IF NOT EXISTS board_tasks (
    id TEXT PRIMARY KEY NOT NULL,
    objective TEXT NOT NULL REFERENCES board_objectives(id),
    position INTEGER NOT NULL,
    body TEXT NOT NULL CHECK (json_valid(body)),
    owner TEXT UNIQUE,
    UNIQUE (objective, position)
  ) STRICT, WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS board_operations (
    id TEXT PRIMARY KEY NOT NULL,
    actor TEXT NOT NULL,
    run_id TEXT NOT NULL,
    objective TEXT NOT NULL REFERENCES board_objectives(id),
    command TEXT NOT NULL CHECK (json_valid(command)),
    receipt TEXT NOT NULL CHECK (json_valid(receipt))
  ) STRICT, WITHOUT ROWID`,
  'CREATE INDEX IF NOT EXISTS board_operation_actor ON board_operations(actor, run_id)',
  `CREATE TABLE IF NOT EXISTS board_formation_replays (
    id TEXT PRIMARY KEY NOT NULL,
    operation TEXT NOT NULL REFERENCES board_operations(id)
  ) STRICT, WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS board_worker_withdrawals (
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    run_id TEXT NOT NULL,
    worker TEXT NOT NULL,
    input_id TEXT NOT NULL,
    PRIMARY KEY (thread_id, run_id, worker, input_id)
  ) STRICT, WITHOUT ROWID`,
]

const explicitContinue = `
  json_extract(q.payload,'$._tag')='InputQueued'
  AND json_extract(q.payload,'$.inputId')=json_extract(NEW.payload,'$.inputId')
  AND json_type(q.payload,'$.continuation')='true' AND json_extract(q.payload,'$.delivery')='Interrupt'
  AND json_extract(q.payload,'$.text')='' AND json_extract(q.payload,'$.attachments')='[]'
  AND json_extract(q.payload,'$.mentions')='[]' AND json_type(q.payload,'$.origin') IS NULL
  AND json_type(q.payload,'$.account') IS NULL AND json_type(q.payload,'$.background') IS NULL
  AND json_extract(q.payload,'$.inputId') NOT GLOB 'room:*'
  AND json_extract(q.payload,'$.inputId') NOT GLOB 'task:*'
  AND json_extract(q.payload,'$.inputId') NOT GLOB 'message:*'`

const interveningWork = `
  SELECT 1 FROM thread_events e
  WHERE e.thread_id=w.thread_id AND e.sequence>w.sequence+1 AND e.sequence NOT IN (q.sequence,result.sequence)
    AND CASE json_extract(e.payload,'$._tag')
      WHEN 'InputWithdrawn' THEN json_extract(e.payload,'$.inputId')=json_extract(q.payload,'$.inputId')
      WHEN 'InputQueued' THEN NOT EXISTS (
        SELECT 1 FROM thread_events withdrawn
        WHERE withdrawn.thread_id=e.thread_id AND withdrawn.sequence>e.sequence
          AND json_extract(withdrawn.payload,'$._tag')='InputWithdrawn'
          AND json_extract(withdrawn.payload,'$.inputId')=json_extract(e.payload,'$.inputId')
      )
      ELSE json_type(e.payload,'$.nested') IS NULL AND json_extract(e.payload,'$._tag') IN (
        'InputAccepted','ProviderAccountChanged','ItemCompleted','ToolCallStarted','ToolCallFinished',
        'QuestionAsked','QuestionAnswered','ResponseEnded','ResponseRetryScheduled','RunCancelled','RunEnded','RunPaused'
      )
    END`

const continuedAttempt = `
  SELECT 1 FROM board_waits w
  JOIN board_runs b USING(thread_id,run_id,objective)
  JOIN board_signals s ON s.operation=w.operation AND s.state='Consumed'
    AND s.thread_id=w.thread_id AND s.objective=w.objective
  JOIN thread_events marker ON marker.thread_id=w.thread_id AND marker.sequence=w.sequence
  JOIN thread_events result ON result.thread_id=w.thread_id AND result.sequence>w.sequence+1
  JOIN thread_events q ON q.thread_id=w.thread_id AND q.sequence>result.sequence AND q.sequence<NEW.sequence
  WHERE w.thread_id=NEW.thread_id AND w.state='Consumed' AND w.settled=0 AND w.takeover IS NULL
    AND w.run_id=json_extract(NEW.payload,'$.runId') AND w.run_id=json_extract(body,'$.state.run')
    AND w.thread_id=json_extract(body,'$.state.member')
    AND w.objective=board_tasks.objective AND w.attempt=json_extract(body,'$.state.attempt')
    AND b.revoked=0 AND b.input_id=(
      SELECT json_extract(payload,'$.inputId') FROM thread_events
      WHERE thread_id=b.thread_id AND sequence<w.sequence AND json_extract(payload,'$.runId')=b.run_id
        AND CASE WHEN json_valid(payload) THEN json_extract(payload,'$._tag')='InputAccepted' END
      ORDER BY sequence LIMIT 1
    )
    AND EXISTS (
      SELECT 1 FROM thread_events
      WHERE thread_id=b.thread_id AND sequence<w.sequence AND json_extract(payload,'$.inputId')=b.input_id
        AND CASE WHEN json_valid(payload) THEN json_extract(payload,'$._tag') IN ('InputQueued','QuestionAnswered') END
        AND json_extract(payload,'$._tag')='InputQueued' AND json_extract(payload,'$.origin.request') IS w.request
    )
    AND json_extract(marker.payload,'$._tag')='ToolCallStarted' AND json_type(marker.payload,'$.nested') IS NULL
    AND json_extract(marker.payload,'$.runId')=w.run_id AND json_extract(marker.payload,'$.toolCallId')=w.tool_call_id
    AND json_extract(marker.payload,'$.boardWait.until')=w.until AND json_extract(marker.payload,'$.boardWait.task') IS w.task
    AND json_extract(result.payload,'$._tag')='ToolCallFinished' AND json_type(result.payload,'$.nested') IS NULL
    AND json_extract(result.payload,'$.runId')=w.run_id AND json_extract(result.payload,'$.toolCallId')=w.tool_call_id
    AND json_extract(result.payload,'$.outcome._tag')='Completed'
    AND CASE WHEN json_valid(json_extract(result.payload,'$.outcome.content')) THEN
      json_extract(json_extract(result.payload,'$.outcome.content'),'$.until','$.task','$.revision')
        = json_array(w.until,s.task,s.revision) END
    AND ${explicitContinue} AND NOT EXISTS (${interveningWork})`

const suspendAttempt = `CREATE TRIGGER board_suspend_attempt BEFORE INSERT ON thread_events
WHEN EXISTS (SELECT 1 FROM board_tasks WHERE owner = NEW.thread_id
        AND json_extract(body, '$.state._tag') = 'Claimed'
        AND CASE WHEN json_valid(NEW.payload) THEN CASE json_extract(NEW.payload, '$._tag')
          WHEN 'InputAccepted' THEN NOT EXISTS (${continuedAttempt})
          WHEN 'CommandSessionClosed' THEN json_extract(NEW.payload, '$.reason') = 'Lost'
          ELSE json_extract(body, '$.state.run') = json_extract(NEW.payload, '$.runId')
            AND json_extract(NEW.payload, '$._tag') IN ('RunPaused', 'RunEnded', 'RunCancelled')
        END END)
BEGIN
  UPDATE team_boards SET revision = revision + 1
    WHERE room = (SELECT o.room FROM board_objectives o JOIN board_tasks t ON t.objective = o.id
      WHERE t.owner = NEW.thread_id);
  UPDATE board_objectives SET revision = revision + 1
    WHERE id = (SELECT objective FROM board_tasks WHERE owner = NEW.thread_id);
  UPDATE board_tasks SET body = json_set(body, '$.state._tag', 'Suspended')
    WHERE owner = NEW.thread_id;
END`

export const installBoardSchema = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  yield* sql.withTransaction(
    Effect.gen(function* () {
      for (const statement of [...tables, ...dispatchSchema, ...boardReportSchema]) {
        yield* sql.unsafe(statement)
      }

      yield* installBoardWaits(sql)

      yield* installBoardMembership(sql)

      const [legacy] = yield* sql`
        SELECT 1 FROM sqlite_schema WHERE name IN ('board_review_ready','board_review_departure')
          AND instr(sql,'board_review_worker_call')=0
      `

      if (legacy) {
        yield* sql`DROP TRIGGER IF EXISTS board_review_departure`

        yield* sql`DROP VIEW IF EXISTS board_review_ready`
      }

      for (const statement of boardReviewDispositions) {
        yield* sql.unsafe(statement)
      }

      yield* sql.unsafe(boardReviewReadiness)

      for (const statement of boardReviewSignals) {
        yield* sql.unsafe(statement)
      }

      yield* sql`
        UPDATE board_reviewers AS a SET manual_revision=(
          SELECT revision FROM board_review_ready WHERE objective=a.objective
        ) WHERE cause IS NULL AND manual_revision IS NULL AND reviewer IS NOT NULL AND sealed_revision IS NULL
      `

      const [current] = yield* sql`
        SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = 'board_suspend_attempt'
      `

      if (current?.sql !== suspendAttempt) {
        yield* sql`DROP TRIGGER IF EXISTS board_suspend_attempt`

        yield* sql.unsafe(suspendAttempt)
      }
    }),
  )
})
