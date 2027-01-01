import { roomWakePairFull } from '@harness/agent-loop/room-schema'
import { roomBudget, roomPaused } from '@harness/agent-loop/room-wakes'
import type { BoardTaskId, BoardWait, ObjectiveId } from '@harness/contracts/board'
import type { RoomId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Clock, Effect } from 'effect'
import type { SqlClient, SqlError } from 'effect/sql'

import { refreshBoardCauses } from './board-signal-causes.ts'
import type { SignalMutation } from './board-signal-causes.ts'

type Sql = SqlClient.SqlClient

const retireBlockedHelp = (event: 'INSERT' | 'UPDATE') => `
  CREATE TRIGGER IF NOT EXISTS board_blocked_help_${event.toLowerCase()} AFTER ${event} ON board_signals
  WHEN NEW.state='Blocked' AND NEW.kind='Complete' AND NEW.operation IS NOT NULL
  BEGIN
    UPDATE board_waits SET state='Cancelled'
    WHERE operation=NEW.operation AND state='Waiting' AND until='Help' AND task=NEW.task;
  END`

export const boardSignalSchema = [
  `CREATE TABLE IF NOT EXISTS board_signal_causes (
    objective TEXT NOT NULL REFERENCES board_objectives(id),
    task TEXT NOT NULL REFERENCES board_tasks(id),
    kind TEXT NOT NULL CHECK (kind IN ('Ready','Block','Resolution','Complete')),
    actor TEXT NOT NULL,
    revision INTEGER NOT NULL,
    active INTEGER NOT NULL CHECK (active IN (0,1)),
    PRIMARY KEY (objective,task,kind)
  ) STRICT, WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS board_live_causes ON board_signal_causes(objective,revision) WHERE active=1`,
  `CREATE TABLE IF NOT EXISTS board_signals (
    objective TEXT NOT NULL REFERENCES board_objectives(id),
    revision INTEGER NOT NULL,
    thread_id TEXT NOT NULL,
    task TEXT NOT NULL REFERENCES board_tasks(id),
    kind TEXT NOT NULL CHECK (kind IN ('Ready','Block','Resolution','Complete')),
    actor TEXT NOT NULL,
    operation TEXT REFERENCES board_waits(operation),
    state TEXT NOT NULL CHECK (state IN ('Pending','Blocked','Consumed')),
    PRIMARY KEY (objective,revision,thread_id,task,kind)
  ) STRICT, WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS board_pending_signal ON board_signals(operation) WHERE state='Pending'`,
  `CREATE INDEX IF NOT EXISTS board_blocked_revision ON board_signals(objective,revision,thread_id) WHERE state='Blocked'`,
  `CREATE UNIQUE INDEX IF NOT EXISTS board_consumed_signal ON board_signals(operation) WHERE state='Consumed'`,
  retireBlockedHelp('INSERT'),
  retireBlockedHelp('UPDATE'),
  `CREATE VIEW IF NOT EXISTS board_signal_targets AS
    SELECT w.operation, w.objective, w.thread_id, w.run_id, w.tool_call_id, w.sequence,
      w.until, c.task, c.kind, c.actor, c.revision
    FROM board_waits w JOIN board_signal_causes c ON c.objective=w.objective
    WHERE w.state='Waiting' AND w.sequence>0 AND c.active=1 AND (w.task IS NULL OR w.task=c.task)
      AND CASE w.until
        WHEN 'Ready' THEN c.kind='Ready'
        WHEN 'Help' THEN CASE WHEN w.task IS NULL THEN c.kind='Block' AND c.actor<>w.thread_id
          ELSE c.kind IN ('Resolution','Complete') END
      END
      AND NOT EXISTS (SELECT 1 FROM board_signals WHERE operation=w.operation AND state='Consumed')
      AND NOT EXISTS (
        SELECT 1 FROM board_signals b WHERE b.objective=w.objective AND b.revision=c.revision
          AND b.thread_id=w.thread_id AND b.state='Blocked'
      )`,
  `CREATE VIEW IF NOT EXISTS board_pending_signals AS
    SELECT t.*, o.room FROM board_signal_targets t
    JOIN board_signals s ON s.operation=t.operation AND s.objective=t.objective
      AND s.thread_id=t.thread_id AND s.revision=t.revision AND s.task=t.task AND s.kind=t.kind
    JOIN board_objectives o ON o.id=t.objective
    WHERE s.state='Pending' AND o.paused=0`,
  `CREATE TRIGGER IF NOT EXISTS board_retire_signals AFTER UPDATE OF state ON board_waits
    WHEN NEW.state<>'Waiting'
    BEGIN
      DELETE FROM board_signals WHERE operation=NEW.operation AND state='Pending';
    END`,
  `CREATE TRIGGER IF NOT EXISTS board_invalidate_signals AFTER UPDATE OF active ON board_signal_causes
    WHEN NEW.active=0
    BEGIN
      DELETE FROM board_signals WHERE objective=OLD.objective AND revision=OLD.revision
        AND task=OLD.task AND kind=OLD.kind AND state='Pending';
    END`,
] as const

const blockedAtChange = (
  sql: Sql,
  objective: ObjectiveId,
  change: SignalMutation,
  now: number,
) => sql`
  INSERT INTO board_signals(objective, revision, thread_id, task, kind, actor, state)
  SELECT o.id, c.revision, m.thread_id, c.task, c.kind, c.actor, 'Blocked'
  FROM board_objectives o JOIN room_members m ON m.room=o.room
  JOIN board_signal_causes c ON c.objective=o.id AND c.active=1
  CROSS JOIN (SELECT ${now} AS instant) clock
  WHERE o.id=${objective} AND c.revision=${change.revision}
    AND EXISTS (SELECT 1 FROM room_wakes)
    AND ${sql.literal(roomWakePairFull('m.thread_id', 'c.actor', 'clock.instant'))}
  ON CONFLICT(objective,revision,thread_id,task,kind) DO NOTHING
`

export const refreshBoardSignals = Effect.fnUntraced(function* (
  sql: Sql,
  objective: ObjectiveId,
  change?: SignalMutation,
) {
  if (!(yield* refreshBoardCauses(sql, objective, change))) {
    return
  }

  const now = yield* Clock.currentTimeMillis

  yield* sql`
    INSERT INTO board_signals(objective, revision, thread_id, task, kind, actor, operation, state)
    SELECT t.objective, t.revision, t.thread_id, t.task, t.kind, t.actor, t.operation,
      CASE WHEN ${sql.literal(roomWakePairFull('t.thread_id', 't.actor', 'clock.instant'))}
        THEN 'Blocked' ELSE 'Pending' END
    FROM board_signal_targets t CROSS JOIN (SELECT ${now} AS instant) clock
    WHERE t.objective=${objective} ${change ? sql`AND t.revision=${change.revision}` : sql``}
    ON CONFLICT(objective,revision,thread_id,task,kind) DO NOTHING
  `

  if (change) {
    yield* blockedAtChange(sql, objective, change, now)
  }
})

type Pending = {
  readonly operation: string
  readonly threadId: ThreadId
  readonly runId: RunId
  readonly toolCallId: ToolCallId
}

export const pendingBoardSignals = Effect.fnUntraced(function* (
  sql: Sql,
  scope = sql`1`,
): Effect.fn.Return<ReadonlyArray<Pending>, SqlError.SqlError> {
  const rows = yield* sql<Pending & { readonly room: RoomId }>`
    SELECT DISTINCT room, operation, thread_id AS threadId, run_id AS runId, tool_call_id AS toolCallId
    FROM (
      SELECT room,operation,thread_id,run_id,tool_call_id,sequence FROM board_pending_signals
      UNION ALL
      SELECT room,operation,thread_id,run_id,tool_call_id,sequence FROM board_pending_reviews
    ) w WHERE ${scope} ORDER BY sequence, operation
  `

  const pending: Array<Pending> = []
  const now = yield* Clock.currentTimeMillis

  for (const [room, waits] of Map.groupBy(rows, (row) => row.room)) {
    if (!roomPaused(yield* roomBudget(sql, room), now)) {
      for (const { operation, threadId, runId, toolCallId } of waits) {
        pending.push({ operation, threadId, runId, toolCallId })
      }
    }
  }

  return pending
})

type Signal = {
  readonly until: BoardWait['until']
  readonly task?: BoardTaskId
  readonly generation?: number
  readonly revision: number
}

type Charge = Signal & {
  readonly room: RoomId
  readonly kind: string
  readonly threadId: ThreadId
  readonly sequence: number
  readonly actor: ThreadId
}

export const admitBoardSignal = Effect.fnUntraced(function* (
  sql: Sql,
  operation: string,
): Effect.fn.Return<Signal | undefined, SqlError.SqlError> {
  const now = yield* Clock.currentTimeMillis

  yield* sql`
    UPDATE board_signals AS s SET state='Blocked'
    FROM (SELECT ${now} AS instant) clock
    WHERE s.operation=${operation} AND s.state='Pending'
      AND ${sql.literal(roomWakePairFull('s.thread_id', 's.actor', 'clock.instant'))}
  `

  yield* sql`
    UPDATE board_reviews AS s SET state='Blocked'
    FROM (SELECT ${now} AS instant) clock
    WHERE s.state='Pending' AND EXISTS (
      SELECT 1 FROM board_pending_reviews r WHERE r.operation=${operation} AND r.objective=s.objective
        AND r.generation=s.generation AND r.revision=s.revision
    ) AND ${sql.literal(roomWakePairFull('s.reviewer', 's.actor', 'clock.instant'))}
  `

  const [signal] = yield* sql<Charge>`
    SELECT until, task, kind, revision, room, thread_id AS threadId, sequence, actor,NULL AS generation
    FROM board_pending_signals WHERE operation=${operation}
    UNION ALL
    SELECT until,NULL,'Review',revision,room,thread_id,sequence,actor,generation
    FROM board_pending_reviews WHERE operation=${operation}
    ORDER BY revision, task LIMIT 1
  `

  if (!signal || roomPaused(yield* roomBudget(sql, signal.room), now)) {
    return
  }

  const { until, task, revision, threadId, sequence, room, actor } = signal

  const [consumed] = yield* until === 'Review'
    ? sql`
    UPDATE board_reviews SET state='Consumed',operation=${operation}
      WHERE objective=(SELECT objective FROM board_waits WHERE operation=${operation})
        AND revision=${revision} AND generation=${signal.generation ?? null} AND state='Pending'
      RETURNING operation
  `
    : sql`
    UPDATE board_signals SET state='Consumed'
    WHERE operation=${operation} AND revision=${revision} AND task=${task ?? null}
      AND kind=${signal.kind} AND state='Pending'
    RETURNING operation
  `

  if (!consumed) {
    return
  }

  yield* sql`
    INSERT INTO room_wakes(thread_id, id, room, author, sequence, woken_at)
    VALUES (${threadId}, ${-sequence}, ${room}, ${actor}, ${revision}, ${now})
  `

  return {
    until,
    revision,
    ...(task && { task }),
    ...(signal.generation && { generation: signal.generation }),
  }
})
