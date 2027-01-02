import { Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

import { dispatchSchema } from './board-dispatch.ts'
import { installBoardMembership } from './board-membership.ts'
import { boardReportSchema } from './board-reports.ts'
import { stoppedTasksView } from './board-stopped-tasks.ts'
import { installBoardWaits } from './board-wait-schema.ts'
import { quotaResumeTable } from './quota-resume-store.ts'

const tables = [
  `CREATE TABLE IF NOT EXISTS team_boards (
    room TEXT PRIMARY KEY NOT NULL REFERENCES rooms(id),
    project TEXT NOT NULL,
    group_id TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision >= 0),
    slots INTEGER NOT NULL CHECK (slots >= 0),
    UNIQUE (group_id)
  ) STRICT, WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS board_objectives (
    id TEXT PRIMARY KEY NOT NULL,
    room TEXT NOT NULL UNIQUE REFERENCES team_boards(room),
    origin TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision >= 0)
  ) STRICT, WITHOUT ROWID`,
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
    criteria TEXT,
    reviewer TEXT,
    generation INTEGER NOT NULL CHECK(generation>=1),
    changes INTEGER NOT NULL DEFAULT 0,
    sealed_revision INTEGER CHECK(sealed_revision>0)
  ) STRICT, WITHOUT ROWID`,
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
    owner TEXT,
    since INTEGER,
    finished INTEGER,
    UNIQUE (objective, position),
    UNIQUE (owner, objective)
  ) STRICT, WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS board_task_open ON board_tasks(objective, position)
    WHERE finished IS NULL`,
  `CREATE INDEX IF NOT EXISTS board_task_finished ON board_tasks(objective, finished)
    WHERE finished IS NOT NULL`,
  `CREATE TABLE IF NOT EXISTS board_operations (
    id TEXT PRIMARY KEY NOT NULL,
    actor TEXT NOT NULL,
    run_id TEXT NOT NULL,
    objective TEXT NOT NULL REFERENCES board_objectives(id),
    command TEXT NOT NULL CHECK (json_valid(command)),
    receipt TEXT NOT NULL CHECK (json_valid(receipt))
  ) STRICT, WITHOUT ROWID`,
  'CREATE INDEX IF NOT EXISTS board_operation_actor ON board_operations(actor, run_id)',
  `CREATE TABLE IF NOT EXISTS board_worker_withdrawals (
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    run_id TEXT NOT NULL,
    worker TEXT NOT NULL,
    input_id TEXT NOT NULL,
    PRIMARY KEY (thread_id, run_id, worker, input_id)
  ) STRICT, WITHOUT ROWID`,
]

const lostCommand = `json_extract(NEW.payload,'$.reason')='Lost' AND EXISTS (
  SELECT 1 FROM thread_events e WHERE e.thread_id=NEW.thread_id AND e.sequence>t.since
    AND json_extract(e.payload,'$._tag')='CommandSessionOpened'
    AND json_extract(e.payload,'$.sessionId')=json_extract(NEW.payload,'$.sessionId')
)`

const claimed = `owner=NEW.thread_id AND json_extract(body,'$.state._tag')='Claimed'`

const suspendAttempt = `CREATE TRIGGER IF NOT EXISTS board_suspend_attempt BEFORE INSERT ON thread_events
WHEN EXISTS (
  SELECT 1 FROM board_tasks t WHERE ${claimed}
    AND CASE WHEN json_valid(NEW.payload) THEN CASE json_extract(NEW.payload,'$._tag')
      WHEN 'RunCancelled' THEN 1
      WHEN 'CommandSessionClosed' THEN ${lostCommand}
    END END
)
BEGIN
  UPDATE team_boards SET revision=revision+1 WHERE room IN (
    SELECT o.room FROM board_objectives o JOIN board_tasks t ON t.objective=o.id WHERE ${claimed}
  );
  UPDATE board_objectives SET revision=revision+1
    WHERE id IN (SELECT t.objective FROM board_tasks t WHERE ${claimed});
  UPDATE board_tasks SET body=json_set(body,'$.state._tag','Suspended') WHERE ${claimed};
END`

export const installBoardSchema = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  yield* sql.withTransaction(
    Effect.gen(function* () {
      for (const statement of [
        ...tables,
        ...dispatchSchema,
        ...boardReportSchema,
        quotaResumeTable,
        stoppedTasksView,
        suspendAttempt,
      ]) {
        yield* sql.unsafe(statement)
      }

      yield* installBoardWaits(sql)

      yield* installBoardMembership(sql)
    }),
  )
})
