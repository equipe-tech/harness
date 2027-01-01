import { roomWakePairFull } from '@harness/agent-loop/room-schema'

const capture = (
  table: string,
  change: string,
  objective: string,
  actor: string,
  instant: string,
  when = '1',
) => `
  CREATE TRIGGER IF NOT EXISTS board_review_${table}_${change.split(' ')[0]?.toLowerCase()}
  AFTER ${change} ON ${table} WHEN ${when}
  BEGIN
    UPDATE board_reviewers SET cause=${actor}, cause_at=${instant}
    WHERE objective IN (${objective}) AND sealed_revision IS NULL AND reviewer IS NOT NULL;
  END`

const bound = (thread: string) => `
  SELECT objective FROM board_runs WHERE thread_id=${thread}
  UNION SELECT objective FROM board_runs WHERE thread_id=(
    SELECT coordinator FROM threads WHERE id=${thread}
  )`

const eventActor = `COALESCE((SELECT coordinator FROM threads WHERE id=NEW.thread_id),NEW.thread_id)`
const now = `CAST(unixepoch('subsec')*1000 AS INTEGER)`

export const boardReviewSignals = [
  `CREATE TABLE IF NOT EXISTS board_reviews (
    objective TEXT NOT NULL REFERENCES board_objectives(id),
    revision INTEGER NOT NULL,
    generation INTEGER NOT NULL,
    reviewer TEXT NOT NULL,
    actor TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('Pending','Blocked','Consumed')),
    operation TEXT REFERENCES board_waits(operation),
    PRIMARY KEY(objective,revision,generation)
  ) STRICT, WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS board_review_invitee ON board_invitations(thread_id,objective)`,
  `CREATE INDEX IF NOT EXISTS board_review_pending ON board_waits(objective,generation)
    WHERE until='Review' AND state='Waiting'`,
  `CREATE VIEW IF NOT EXISTS board_pending_reviews AS
    SELECT w.operation,w.objective,w.thread_id,w.run_id,w.tool_call_id,w.sequence,w.until,
      s.generation,s.actor,s.revision,r.room
    FROM board_waits w JOIN board_reviews s ON w.objective=s.objective AND w.generation=s.generation
      AND w.thread_id=s.reviewer AND s.state='Pending'
    JOIN board_review_ready r ON s.objective=r.objective AND s.revision=r.revision
      AND r.reviewer=s.reviewer AND r.generation=s.generation
    WHERE w.state='Waiting' AND w.settled=0 AND w.until='Review'`,
  `CREATE TRIGGER IF NOT EXISTS board_review_offer AFTER UPDATE OF cause ON board_reviewers
    WHEN NEW.reviewer IS NOT NULL AND NEW.sealed_revision IS NULL AND NEW.cause IS NOT NULL
    BEGIN
      INSERT INTO board_reviews(objective, revision, generation, reviewer, actor, state)
      SELECT objective,revision,generation,reviewer,NEW.cause,
        CASE WHEN ${roomWakePairFull('NEW.reviewer', 'NEW.cause', 'NEW.cause_at')}
          THEN 'Blocked' ELSE 'Pending' END
      FROM board_review_ready WHERE objective=NEW.objective AND revision IS NOT NEW.manual_revision
      ON CONFLICT(objective,revision,generation) DO NOTHING;
    END`,
  `CREATE TRIGGER IF NOT EXISTS board_review_changed AFTER UPDATE OF revision,paused ON board_objectives
    BEGIN
      DELETE FROM board_reviews WHERE objective=NEW.id AND state='Pending'
        AND (revision<>NEW.revision OR NEW.paused=1);
      UPDATE board_waits SET state='Cancelled' WHERE objective=NEW.id AND until='Review'
        AND settled=0 AND state='Consumed' AND EXISTS (
          SELECT 1 FROM board_reviews s WHERE s.operation=board_waits.operation AND s.revision<>NEW.revision
        );
    END`,
  `CREATE TRIGGER IF NOT EXISTS board_review_revoked AFTER UPDATE OF reviewer,generation,sealed_revision ON board_reviewers
    WHEN NEW.generation<>OLD.generation OR NEW.reviewer IS NOT OLD.reviewer OR NEW.sealed_revision IS NOT NULL
    BEGIN
      DELETE FROM board_reviews WHERE objective=NEW.objective AND state='Pending';
      UPDATE board_waits SET state='Cancelled'
        WHERE objective=NEW.objective AND until='Review' AND settled=0;
    END`,
  capture(
    'thread_events',
    'INSERT',
    `
    ${bound('NEW.thread_id')}
    UNION SELECT objective FROM board_invitations WHERE thread_id=NEW.thread_id
      AND input_id=json_extract(NEW.payload,'$.inputId')`,
    eventActor,
    'NEW.recorded_at',
    `CASE WHEN json_valid(NEW.payload) THEN json_extract(NEW.payload,'$._tag') IN
    ('RunEnded','RunCancelled','InputWithdrawn','InputAccepted','QuestionAnswered','ThreadRequestClosed',
    'CommandSessionClosed','TaskFinished','ToolCallFinished','CellEnded') END`,
  ),
  capture(
    'board_invitations',
    'UPDATE OF retired',
    'NEW.objective',
    'NEW.thread_id',
    now,
    'NEW.retired=1',
  ),
  capture('board_worker_withdrawals', 'INSERT', bound('NEW.thread_id'), 'NEW.thread_id', now),
  capture('background_waits', 'DELETE', bound('OLD.thread_id'), 'OLD.thread_id', now),
  `CREATE TRIGGER IF NOT EXISTS board_review_handoff AFTER INSERT ON board_signals
    WHEN NEW.state='Pending'
    BEGIN
      DELETE FROM board_reviews WHERE objective=NEW.objective AND state='Pending';
    END`,
  capture(
    'board_signals',
    'UPDATE OF state',
    'NEW.objective',
    'NEW.thread_id',
    now,
    "NEW.state='Blocked' AND OLD.state='Pending'",
  ),
]
