import { Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

import { dispatchSchema } from './board-dispatch.ts'
import { installBoardMembership } from './board-membership.ts'
import { boardReportSchema } from './board-reports.ts'
import { stoppedTasksView } from './board-stopped-tasks.ts'
import { installBoardWaits } from './board-wait-schema.ts'
import { quotaResumeTable } from './quota-resume-store.ts'
import { teamLimitSchema } from './team-limit.ts'

const tables = [
  `CREATE TABLE IF NOT EXISTS team_boards (
    room TEXT PRIMARY KEY NOT NULL REFERENCES rooms(id),
    objective TEXT NOT NULL UNIQUE,
    project TEXT NOT NULL,
    group_id TEXT NOT NULL,
    origin TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision >= 0),
    slots INTEGER NOT NULL CHECK (slots >= 0),
    UNIQUE (group_id)
  ) STRICT, WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS board_runs (
    thread_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    objective TEXT NOT NULL REFERENCES team_boards(objective),
    input_id TEXT NOT NULL,
    revoked INTEGER NOT NULL CHECK (revoked IN (0, 1)),
    PRIMARY KEY (thread_id, run_id),
    UNIQUE (thread_id, input_id)
  ) STRICT, WITHOUT ROWID`,
  'CREATE INDEX IF NOT EXISTS board_run_objective ON board_runs(objective)',
  `CREATE TABLE IF NOT EXISTS board_reviewers (
    objective TEXT PRIMARY KEY NOT NULL REFERENCES team_boards(objective),
    criteria TEXT,
    reviewer TEXT,
    generation INTEGER NOT NULL CHECK(generation>=1),
    changes INTEGER NOT NULL DEFAULT 0,
    sealed_revision INTEGER CHECK(sealed_revision>0)
  ) STRICT, WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS board_invitations (
    input_id TEXT PRIMARY KEY NOT NULL,
    objective TEXT NOT NULL REFERENCES team_boards(objective),
    thread_id TEXT NOT NULL,
    source TEXT NOT NULL,
    source_sequence INTEGER NOT NULL,
    target_sequence INTEGER NOT NULL,
    retired INTEGER NOT NULL CHECK (retired IN (0, 1))
  ) STRICT, WITHOUT ROWID`,
  'CREATE INDEX IF NOT EXISTS board_invitation_objective ON board_invitations(objective)',
  `CREATE TABLE IF NOT EXISTS board_tasks (
    id TEXT PRIMARY KEY NOT NULL,
    objective TEXT NOT NULL REFERENCES team_boards(objective),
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
    objective TEXT NOT NULL REFERENCES team_boards(objective),
    command TEXT NOT NULL CHECK (json_valid(command)),
    receipt TEXT NOT NULL CHECK (json_valid(receipt))
  ) STRICT, WITHOUT ROWID`,
  'CREATE INDEX IF NOT EXISTS board_operation_actor ON board_operations(actor, run_id)',
  `CREATE TABLE IF NOT EXISTS board_worker_withdrawals (
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    worker TEXT NOT NULL,
    input_id TEXT NOT NULL,
    PRIMARY KEY (thread_id, worker, input_id)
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
  UPDATE team_boards SET revision=revision+1
    WHERE objective IN (SELECT t.objective FROM board_tasks t WHERE ${claimed});
  UPDATE board_tasks SET body=json_set(body,'$.state._tag','Suspended') WHERE ${claimed};
END`

const dropEarlierBoards = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  const objects = yield* sql<{
    readonly type: 'table' | 'trigger' | 'view'
    readonly name: string
  }>`
    SELECT type, name FROM sqlite_schema
    WHERE type IN ('table', 'trigger', 'view') AND (name = 'team_boards' OR name GLOB 'board_*')
      AND EXISTS (SELECT 1 FROM sqlite_schema WHERE name = 'board_objectives')
    ORDER BY type = 'table', type = 'view'
  `

  for (const { type, name } of objects) {
    yield* sql`DROP ${sql.literal(type)} IF EXISTS ${sql(name)}`
  }
})

export const installBoardSchema = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* dropEarlierBoards(sql)

      for (const statement of [
        ...tables,
        ...dispatchSchema,
        ...boardReportSchema,
        quotaResumeTable,
        ...teamLimitSchema,
        ...stoppedTasksView,
        suspendAttempt,
      ]) {
        yield* sql.unsafe(statement)
      }

      yield* installBoardWaits(sql)

      yield* installBoardMembership(sql)
    }),
  )
})
