import { boardSignalSchema } from './board-signals.ts'

export const boardWaitSchema = [
  `CREATE TABLE IF NOT EXISTS board_waits (
    operation TEXT PRIMARY KEY NOT NULL,
    thread_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    tool_call_id TEXT NOT NULL,
    objective TEXT NOT NULL REFERENCES board_objectives(id),
    until TEXT NOT NULL CHECK (until IN ('Ready','Help')),
    task TEXT,
    attempt TEXT,
    sequence INTEGER NOT NULL CHECK (sequence>0),
    request TEXT,
    takeover TEXT,
    settled INTEGER NOT NULL DEFAULT 0 CHECK (settled IN (0,1)),
    state TEXT NOT NULL CHECK (state IN ('Waiting','Consumed','Cancelled')),
    UNIQUE(thread_id, sequence)
  ) STRICT, WITHOUT ROWID`,
  `CREATE UNIQUE INDEX IF NOT EXISTS board_wait_slot ON board_waits(thread_id) WHERE state='Waiting'`,
  `CREATE INDEX IF NOT EXISTS board_wait_followups ON board_waits(thread_id,state) WHERE settled=0`,
  `CREATE INDEX IF NOT EXISTS board_wait_invitation ON board_waits(request) WHERE settled=0`,
  ...boardSignalSchema,
  `CREATE TRIGGER IF NOT EXISTS board_wait_closed AFTER INSERT ON thread_events
  WHEN EXISTS (SELECT 1 FROM board_waits WHERE thread_id=NEW.thread_id AND settled=0)
    AND json_valid(NEW.payload)
  BEGIN
    UPDATE board_waits SET settled=1 WHERE thread_id=NEW.thread_id AND settled=0
      AND takeover=json_extract(NEW.payload,'$.inputId')
      AND json_extract(NEW.payload,'$._tag')='InputAccepted';
    UPDATE board_waits SET takeover=NULL,
      settled=EXISTS(SELECT 1 FROM thread_events e WHERE e.thread_id=NEW.thread_id
        AND e.sequence>board_waits.sequence AND json_extract(e.payload,'$._tag')='RunCancelled'
        AND json_extract(e.payload,'$.runId')=board_waits.run_id)
      WHERE thread_id=NEW.thread_id AND settled=0 AND takeover=json_extract(NEW.payload,'$.inputId')
        AND json_extract(NEW.payload,'$._tag')='InputWithdrawn';
    UPDATE board_waits SET settled=1 WHERE thread_id=NEW.thread_id AND settled=0
      AND run_id=json_extract(NEW.payload,'$.runId') AND takeover IS NULL
      AND (json_extract(NEW.payload,'$._tag') IN ('RunCancelled','RunEnded','RunPaused')
        OR (state='Consumed' AND json_extract(NEW.payload,'$._tag') IN
          ('ItemCompleted','InputAccepted','QuestionAsked','QuestionAnswered','ResponseRetryScheduled')));
  END`,
  `CREATE TRIGGER IF NOT EXISTS board_wait_source_stopped AFTER INSERT ON thread_events
  WHEN CASE WHEN json_valid(NEW.payload) THEN json_extract(NEW.payload,'$._tag')
    IN ('RunCancelled','ProviderAccountChanged','ThreadRequestClosed') END
  BEGIN
    UPDATE board_waits SET state='Cancelled'
    WHERE settled=0 AND request IN (
      SELECT i.input_id FROM board_invitations i JOIN board_dispatches d USING(input_id)
      JOIN thread_events e ON e.thread_id=i.source AND e.sequence=d.source_sequence
      WHERE i.source=NEW.thread_id AND d.source_sequence<NEW.sequence
        AND CASE json_extract(NEW.payload,'$._tag')
          WHEN 'ThreadRequestClosed' THEN i.input_id=json_extract(NEW.payload,'$.request')
          WHEN 'RunCancelled' THEN json_extract(e.payload,'$.runId')=json_extract(NEW.payload,'$.runId')
          ELSE 1 END
    );
  END`,
  `CREATE TRIGGER IF NOT EXISTS board_wait_target_closed AFTER UPDATE OF body ON board_tasks
  WHEN json_extract(NEW.body,'$.state._tag') IN ('Completed','Cancelled')
  BEGIN
    UPDATE board_waits SET state='Cancelled'
      WHERE state='Waiting' AND objective=NEW.objective AND task=NEW.id AND
        (until='Ready' OR json_extract(NEW.body,'$.state._tag')='Cancelled');
  END`,
  `CREATE TRIGGER IF NOT EXISTS board_wait_exit AFTER INSERT ON thread_events
  WHEN EXISTS (SELECT 1 FROM board_waits WHERE thread_id=NEW.thread_id AND settled=0 AND state<>'Cancelled')
    AND json_valid(NEW.payload)
  BEGIN
    UPDATE board_waits SET state='Cancelled',
      takeover=CASE WHEN json_extract(NEW.payload,'$._tag')='InputQueued' THEN json_extract(NEW.payload,'$.inputId') END
    WHERE thread_id=NEW.thread_id AND
      (state='Waiting' OR (state='Consumed' AND settled=0 AND json_extract(NEW.payload,'$._tag')='InputQueued'))
      AND CASE json_extract(NEW.payload,'$._tag')
      WHEN 'InputQueued' THEN json_type(NEW.payload,'$.origin') IS NULL
        AND json_type(NEW.payload,'$.background') IS NULL AND json_type(NEW.payload,'$.continuation') IS NULL
        AND json_extract(NEW.payload,'$.inputId') NOT GLOB 'room:*'
        AND json_extract(NEW.payload,'$.inputId') NOT GLOB 'task:*'
        AND json_extract(NEW.payload,'$.inputId') NOT GLOB 'message:*'
      WHEN 'InputAccepted' THEN 1
      WHEN 'ProviderAccountChanged' THEN 1
      WHEN 'CommandSessionClosed' THEN json_extract(NEW.payload,'$.reason')='Lost'
      WHEN 'ToolCallFinished' THEN json_extract(NEW.payload,'$.runId')=run_id
        AND json_extract(NEW.payload,'$.toolCallId')=tool_call_id AND json_type(NEW.payload,'$.nested') IS NULL
      ELSE json_extract(NEW.payload,'$.runId')=run_id AND json_extract(NEW.payload,'$._tag') IN
        ('RunEnded','RunPaused','RunCancelled','QuestionAsked','QuestionAnswered')
    END;
  END`,
  `CREATE TRIGGER IF NOT EXISTS board_wait_revoked AFTER UPDATE OF revoked ON board_runs
  WHEN NEW.revoked=1
  BEGIN
    UPDATE board_waits SET state='Cancelled'
      WHERE thread_id=NEW.thread_id AND run_id=NEW.run_id AND settled=0;
  END`,
  `CREATE TRIGGER IF NOT EXISTS board_wait_retired AFTER UPDATE OF retired ON board_invitations
  WHEN NEW.retired=1
  BEGIN
    UPDATE board_waits SET state='Cancelled'
      WHERE request=NEW.input_id AND settled=0;
  END`,
  `CREATE TRIGGER IF NOT EXISTS board_wait_lost AFTER UPDATE OF state ON board_waits
  WHEN OLD.state<>'Cancelled' AND NEW.state='Cancelled' AND OLD.attempt IS NOT NULL AND EXISTS (
    SELECT 1 FROM board_tasks WHERE owner=OLD.thread_id AND objective=OLD.objective
      AND json_extract(body,'$.state._tag')='Claimed'
      AND json_extract(body,'$.state.run')=OLD.run_id AND json_extract(body,'$.state.attempt')=OLD.attempt
  )
  BEGIN
    UPDATE board_tasks SET body=json_set(body,'$.state._tag','Suspended') WHERE owner=OLD.thread_id;
    UPDATE board_objectives SET revision=revision+1 WHERE id=OLD.objective;
    UPDATE team_boards SET revision=revision+1 WHERE room=(SELECT room FROM board_objectives WHERE id=OLD.objective);
  END`,
]
