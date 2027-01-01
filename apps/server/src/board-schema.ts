import { Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

import { dispatchSchema } from './board-dispatch.ts'
import { installBoardMembership } from './board-membership.ts'
import { boardWaitSchema } from './board-wait-schema.ts'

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

const suspendAttempt = `CREATE TRIGGER board_suspend_attempt AFTER INSERT ON thread_events
WHEN EXISTS (SELECT 1 FROM board_tasks WHERE owner = NEW.thread_id
        AND json_extract(body, '$.state._tag') = 'Claimed'
        AND CASE WHEN json_valid(NEW.payload) THEN
          json_extract(NEW.payload, '$._tag') = 'InputAccepted'
          OR (json_extract(NEW.payload, '$._tag') = 'CommandSessionClosed'
            AND json_extract(NEW.payload, '$.reason') = 'Lost')
          OR (json_extract(body, '$.state.run') = json_extract(NEW.payload, '$.runId')
            AND json_extract(NEW.payload, '$._tag') IN ('RunPaused', 'RunEnded', 'RunCancelled'))
        END)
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
      for (const statement of [...tables, ...dispatchSchema, ...boardWaitSchema]) {
        yield* sql.unsafe(statement)
      }

      yield* installBoardMembership(sql)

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
