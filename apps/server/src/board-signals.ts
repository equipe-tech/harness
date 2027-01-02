import { roomWakePairFull } from '@harness/agent-loop/room-schema'
import { roomBudget, roomPaused } from '@harness/agent-loop/room-wakes'
import type { BoardTaskId, BoardWait, ObjectiveId } from '@harness/contracts/board'
import type { RoomId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Clock, Effect } from 'effect'
import type { SqlClient, SqlError, Statement } from 'effect/sql'

import { refreshBoardCauses, signalKinds } from './board-signal-causes.ts'
import type { SignalMutation } from './board-signal-causes.ts'

type Sql = SqlClient.SqlClient

const kindCheck = `kind TEXT NOT NULL CHECK (kind IN (${signalKinds.map((kind) => `'${kind}'`).join(',')}))`

const retireBlockedHelp = (event: 'INSERT' | 'UPDATE') => `
  CREATE TRIGGER IF NOT EXISTS board_blocked_help_${event.toLowerCase()} AFTER ${event} ON board_signals
  WHEN NEW.state='Blocked' AND NEW.kind IN ('Complete','Cancel') AND NEW.operation IS NOT NULL
  BEGIN
    UPDATE board_waits SET state='Cancelled'
    WHERE operation=NEW.operation AND state='Waiting' AND task=NEW.task;
  END`

export const boardSignalSchema = [
  `CREATE TABLE IF NOT EXISTS board_signal_causes (
    objective TEXT NOT NULL REFERENCES team_boards(objective),
    task TEXT NOT NULL REFERENCES board_tasks(id),
    ${kindCheck},
    actor TEXT NOT NULL,
    revision INTEGER NOT NULL,
    occurrence INTEGER NOT NULL,
    active INTEGER NOT NULL CHECK (active IN (0,1)),
    PRIMARY KEY (objective,task,kind)
  ) STRICT, WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS board_live_causes ON board_signal_causes(objective,revision) WHERE active=1`,
  `CREATE TABLE IF NOT EXISTS board_signals (
    objective TEXT NOT NULL REFERENCES team_boards(objective),
    revision INTEGER NOT NULL,
    thread_id TEXT NOT NULL,
    task TEXT NOT NULL REFERENCES board_tasks(id),
    ${kindCheck},
    occurrence INTEGER NOT NULL,
    actor TEXT NOT NULL,
    operation TEXT REFERENCES board_waits(operation),
    state TEXT NOT NULL CHECK (state IN ('Pending','Blocked','Consumed')),
    PRIMARY KEY (objective,revision,thread_id,task,kind,occurrence)
  ) STRICT, WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS board_pending_signal ON board_signals(operation) WHERE state='Pending'`,
  `CREATE INDEX IF NOT EXISTS board_blocked_revision ON board_signals(objective,revision,thread_id) WHERE state='Blocked'`,
  `CREATE UNIQUE INDEX IF NOT EXISTS board_consumed_signal ON board_signals(operation) WHERE state='Consumed'`,
  retireBlockedHelp('INSERT'),
  retireBlockedHelp('UPDATE'),
  `CREATE VIEW IF NOT EXISTS board_signal_targets AS
    SELECT w.operation, w.objective, w.thread_id, w.run_id, w.tool_call_id, w.sequence,
      w.until, c.task, c.kind, c.actor, c.revision, c.occurrence
    FROM board_waits w JOIN board_signal_causes c ON c.objective=w.objective
    WHERE w.state='Waiting' AND w.sequence>0 AND c.active=1 AND (w.task IS NULL OR w.task=c.task)
      AND CASE w.until
        WHEN 'Ready' THEN c.kind='Ready' OR (w.task IS NOT NULL AND c.kind IN ('Complete','Cancel','Stop'))
        WHEN 'Help' THEN CASE WHEN w.task IS NULL THEN c.kind IN ('Block','Stop') AND c.actor<>w.thread_id
          ELSE c.kind IN ('Resolution','Complete','Cancel','Stop') END
        WHEN 'Review' THEN c.kind='Review'
      END
      AND NOT EXISTS (SELECT 1 FROM board_signals WHERE operation=w.operation AND state='Consumed')
      AND NOT EXISTS (
        SELECT 1 FROM board_signals b WHERE b.objective=w.objective AND b.revision=c.revision
          AND b.occurrence=c.occurrence AND b.thread_id=w.thread_id AND b.state='Blocked'
      )`,
  `CREATE VIEW IF NOT EXISTS board_pending_signals AS
    SELECT t.*, b.room FROM board_signal_targets t
    JOIN board_signals s ON s.operation=t.operation AND s.objective=t.objective
      AND s.thread_id=t.thread_id AND s.revision=t.revision AND s.task=t.task AND s.kind=t.kind
      AND s.occurrence=t.occurrence
    JOIN team_boards b ON b.objective=t.objective
    WHERE s.state='Pending'`,
  `CREATE TRIGGER IF NOT EXISTS board_retire_signals AFTER UPDATE OF state ON board_waits
    WHEN NEW.state<>'Waiting'
    BEGIN
      DELETE FROM board_signals WHERE operation=NEW.operation AND state='Pending';
    END`,
  `CREATE TRIGGER IF NOT EXISTS board_invalidate_signals AFTER UPDATE OF active ON board_signal_causes
    WHEN NEW.active=0
    BEGIN
      DELETE FROM board_signals WHERE objective=OLD.objective AND revision=OLD.revision
        AND task=OLD.task AND kind=OLD.kind AND occurrence=OLD.occurrence AND state='Pending';
    END`,
] as const

const blockedAtChange = (sql: Sql, objective: ObjectiveId, revision: number, now: number) => sql`
  INSERT INTO board_signals(objective, revision, thread_id, task, kind, occurrence, actor, state)
  SELECT b.objective, c.revision, m.thread_id, c.task, c.kind, c.occurrence, c.actor, 'Blocked'
  FROM team_boards b JOIN room_members m ON m.room=b.room
  JOIN board_signal_causes c ON c.objective=b.objective AND c.active=1
  CROSS JOIN (SELECT ${now} AS instant) clock
  WHERE b.objective=${objective} AND c.revision=${revision} AND c.kind<>'Stop'
    AND EXISTS (SELECT 1 FROM room_wakes)
    AND ${sql.literal(roomWakePairFull('m.thread_id', 'c.actor', 'clock.instant'))}
  ON CONFLICT DO NOTHING
`

const offerSignals = (
  sql: Sql,
  objective: ObjectiveId,
  now: number,
  scope: Statement.Fragment = sql`1`,
) => sql`
  INSERT INTO board_signals(objective, revision, thread_id, task, kind, occurrence, actor, operation, state)
  SELECT t.objective, t.revision, t.thread_id, t.task, t.kind, t.occurrence, t.actor, t.operation,
    CASE WHEN ${sql.literal(roomWakePairFull('t.thread_id', 't.actor', 'clock.instant'))}
      THEN 'Blocked' ELSE 'Pending' END
  FROM board_signal_targets t CROSS JOIN (SELECT ${now} AS instant) clock
  WHERE t.objective=${objective} AND ${scope}
  ON CONFLICT DO NOTHING
`

export const refreshBoardSignals = Effect.fnUntraced(function* (
  sql: Sql,
  objective: ObjectiveId,
  change: SignalMutation,
) {
  if (yield* refreshBoardCauses(sql, objective, change)) {
    const now = yield* Clock.currentTimeMillis

    yield* offerSignals(sql, objective, now, sql`t.revision=${change.revision}`)

    yield* blockedAtChange(sql, objective, change.revision, now)
  }
})

const retireStops = (sql: Sql, objective: Statement.Fragment) => sql`
    UPDATE board_signal_causes SET active=0
    WHERE objective=(${objective}) AND kind='Stop' AND active=1 AND NOT EXISTS (
      SELECT 1 FROM board_stopped_tasks s
      WHERE s.task=board_signal_causes.task AND s.sequence=occurrence
    )
  `

export const offerBoardSignals = Effect.fnUntraced(function* (sql: Sql, objective: ObjectiveId) {
  yield* retireStops(sql, sql`SELECT ${objective}`)

  yield* sql`
    INSERT INTO board_signal_causes(objective, task, kind, actor, revision, occurrence, active)
    SELECT s.objective, s.task, 'Stop', s.owner, b.revision, s.sequence, 1
    FROM board_stopped_tasks s JOIN team_boards b ON b.objective=s.objective
    WHERE s.objective=${objective}
    ON CONFLICT(objective, task, kind) DO UPDATE SET actor=excluded.actor,
      revision=excluded.revision, occurrence=excluded.occurrence, active=1
      WHERE active=0 OR occurrence<>excluded.occurrence
  `

  yield* offerSignals(sql, objective, yield* Clock.currentTimeMillis)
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
    FROM board_pending_signals w WHERE ${scope} ORDER BY sequence, operation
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
  readonly task: BoardTaskId
  readonly cause: string
  readonly revision: number
}

type Charge = Omit<Signal, 'cause'> & {
  readonly room: RoomId
  readonly kind: string
  readonly threadId: ThreadId
  readonly sequence: number
  readonly occurrence: number
  readonly actor: ThreadId
}

export const admitBoardSignal = Effect.fnUntraced(function* (
  sql: Sql,
  operation: string,
): Effect.fn.Return<Signal | undefined, SqlError.SqlError> {
  const now = yield* Clock.currentTimeMillis

  yield* retireStops(sql, sql`SELECT objective FROM board_waits WHERE operation=${operation}`)

  yield* sql`
    UPDATE board_signals AS s SET state='Blocked'
    FROM (SELECT ${now} AS instant) clock
    WHERE s.operation=${operation} AND s.state='Pending'
      AND ${sql.literal(roomWakePairFull('s.thread_id', 's.actor', 'clock.instant'))}
  `

  const [signal] = yield* sql<Charge>`
    SELECT until, task, kind, revision, room, thread_id AS threadId, sequence, actor, occurrence
    FROM board_pending_signals WHERE operation=${operation}
    ORDER BY revision, task LIMIT 1
  `

  if (!signal || roomPaused(yield* roomBudget(sql, signal.room), now)) {
    return
  }

  const { until, task, revision, threadId, sequence, room, actor, kind: cause, occurrence } = signal

  const [consumed] = yield* sql`
    UPDATE board_signals SET state='Consumed'
    WHERE operation=${operation} AND revision=${revision} AND task=${task}
      AND kind=${cause} AND occurrence=${occurrence} AND state='Pending'
    RETURNING operation
  `

  if (!consumed) {
    return
  }

  yield* sql`
    INSERT INTO room_wakes(thread_id, id, room, author, sequence, woken_at)
    VALUES (${threadId}, ${-sequence}, ${room}, ${actor}, ${revision}, ${now})
  `

  return { until, task, cause, revision }
})
