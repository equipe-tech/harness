import { Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

import { boardSignalSchema } from './board-signals.ts'

const retireDisabled = `UPDATE board_waits SET state='Cancelled'
  WHERE (
    (state='Waiting' AND settled=0) OR
    (state='Consumed' AND NOT EXISTS (
      SELECT 1 FROM thread_events e
      WHERE e.thread_id=board_waits.thread_id AND e.sequence>board_waits.sequence+1
        AND json_extract(e.payload,'$.runId')=board_waits.run_id
        AND json_extract(e.payload,'$._tag') IN (
          'RunCancelled','RunEnded','QuestionAsked','QuestionAnswered','ResponseEnded'
        )
    ))
  )`

const coordinationDisabled = (event: 'INSERT' | 'UPDATE') => `
  CREATE TRIGGER IF NOT EXISTS board_coordination_disabled_${event.toLowerCase()} AFTER ${event} ON workspace_settings
  WHEN NEW.name='coordination' AND NEW.value='false'
  BEGIN
    ${retireDisabled};
  END`

const boardWaitSchema = [
  `CREATE TABLE IF NOT EXISTS board_waits (
    operation TEXT PRIMARY KEY NOT NULL,
    thread_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    tool_call_id TEXT NOT NULL,
    objective TEXT NOT NULL REFERENCES board_objectives(id),
    until TEXT NOT NULL CHECK (until IN ('Ready','Help','Review')),
    task TEXT,
    sequence INTEGER NOT NULL CHECK (sequence>0),
    request TEXT,
    settled INTEGER NOT NULL DEFAULT 0 CHECK (settled IN (0,1)),
    state TEXT NOT NULL CHECK (state IN ('Waiting','Consumed','Cancelled')),
    UNIQUE(thread_id, sequence)
  ) STRICT, WITHOUT ROWID`,
  `CREATE UNIQUE INDEX IF NOT EXISTS board_wait_slot ON board_waits(thread_id) WHERE state='Waiting'`,
  `CREATE INDEX IF NOT EXISTS board_wait_followups ON board_waits(thread_id,state) WHERE settled=0`,
  `CREATE INDEX IF NOT EXISTS board_wait_invitation ON board_waits(request) WHERE settled=0`,
  `CREATE INDEX IF NOT EXISTS board_wait_objective ON board_waits(objective,state) WHERE settled=0`,
  `CREATE INDEX IF NOT EXISTS board_wait_cancelled ON board_waits(thread_id) WHERE settled=0 AND state='Cancelled'`,
  `CREATE INDEX IF NOT EXISTS board_invitation_source ON board_invitations(source)`,
  `CREATE TABLE IF NOT EXISTS board_refunded_rooms (
    room TEXT PRIMARY KEY NOT NULL REFERENCES team_boards(room)
  ) STRICT, WITHOUT ROWID`,
  `CREATE TRIGGER IF NOT EXISTS board_departure_refund AFTER DELETE ON room_wakes
  WHEN OLD.counted=1 AND OLD.cause='Post' AND EXISTS (SELECT 1 FROM team_boards WHERE room=OLD.room)
    AND NOT EXISTS (SELECT 1 FROM room_members WHERE thread_id=OLD.thread_id AND room=OLD.room)
  BEGIN
    INSERT INTO board_refunded_rooms(room) VALUES (OLD.room) ON CONFLICT DO NOTHING;
  END`,
  ...boardSignalSchema,
  `CREATE TRIGGER IF NOT EXISTS board_wait_closed AFTER INSERT ON thread_events
  WHEN EXISTS (SELECT 1 FROM board_waits WHERE thread_id=NEW.thread_id AND settled=0)
    AND json_valid(NEW.payload)
  BEGIN
    UPDATE board_waits SET settled=1 WHERE thread_id=NEW.thread_id AND settled=0
      AND run_id=json_extract(NEW.payload,'$.runId')
      AND (json_extract(NEW.payload,'$._tag') IN ('RunCancelled','RunEnded','RunPaused')
        OR (state='Consumed' AND json_extract(NEW.payload,'$._tag') IN
          ('ItemCompleted','QuestionAsked','QuestionAnswered','ResponseRetryScheduled'))
        OR (state<>'Waiting' AND json_extract(NEW.payload,'$._tag')='InputAccepted'));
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
  `CREATE TRIGGER IF NOT EXISTS board_wait_exit AFTER INSERT ON thread_events
  WHEN EXISTS (SELECT 1 FROM board_waits WHERE thread_id=NEW.thread_id AND state='Waiting')
    AND json_valid(NEW.payload)
  BEGIN
    UPDATE board_waits SET state='Cancelled',
      settled=settled OR json_extract(NEW.payload,'$._tag')='ToolCallFinished'
    WHERE thread_id=NEW.thread_id AND state='Waiting' AND CASE json_extract(NEW.payload,'$._tag')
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
  coordinationDisabled('INSERT'),
  coordinationDisabled('UPDATE'),
]

export const installBoardWaits = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  for (const statement of boardWaitSchema) {
    yield* sql.unsafe(statement)
  }

  yield* sql.unsafe(`${retireDisabled} AND EXISTS (
      SELECT 1 FROM workspace_settings WHERE name='coordination' AND value='false'
    )`)
})
