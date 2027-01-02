import { Effect, Function } from 'effect'
import type { SqlClient, Statement } from 'effect/sql'

import {
  insertedLifecycle,
  insertedRunEvent,
  lifecycleEvent as isLifecycle,
  receiptEvent as isReceipt,
  runEvent,
} from './thread-event-filters.ts'
import { installWorkspaceWaitIndex, workspaceWaitIndex } from './workspace-thread-waits.ts'

const maxSafeInteger = String(Number.MAX_SAFE_INTEGER)

const isTerminal = (sql: SqlClient.SqlClient, payload: Statement.Fragment) => sql`
  CASE WHEN json_valid(${payload}) AND json_extract(${payload}, '$._tag') IN ('RunEnded', 'RunCancelled') THEN 1 ELSE 0 END
`

const validTime = (sql: SqlClient.SqlClient, column: Statement.Fragment) => sql`
  (${column} IS NULL OR (typeof(${column}) = 'integer' AND ${column} BETWEEN 0 AND ${sql.literal(maxSafeInteger)}))
`

const safeTime = (sql: SqlClient.SqlClient, column: Statement.Fragment) => sql`
  CASE WHEN typeof(${column}) = 'integer' AND ${column} BETWEEN 0 AND ${sql.literal(maxSafeInteger)} THEN ${column} END
`

const nonEmptyText = (sql: SqlClient.SqlClient, payload: Statement.Fragment, path: string) => sql`
  COALESCE(json_type(${payload}, ${sql.literal(`'${path}'`)}) = 'text' AND json_extract(${payload}, ${sql.literal(`'${path}'`)}) <> '', 0)
`

const isCleanRunEnded = (
  sql: SqlClient.SqlClient,
  payload: Statement.Fragment,
  recordedAt: Statement.Fragment,
) => sql`
  (json_valid(${payload}) AND json_extract(${payload}, '$._tag') = 'RunEnded'
    AND ${nonEmptyText(sql, payload, '$.runId')}
    AND json_type(${payload}, '$.failure') IS NULL
    AND ${validTime(sql, recordedAt)})
`

const isCleanRunCancelled = (
  sql: SqlClient.SqlClient,
  payload: Statement.Fragment,
  recordedAt: Statement.Fragment,
) => sql`
  (json_valid(${payload}) AND json_extract(${payload}, '$._tag') = 'RunCancelled'
    AND ${nonEmptyText(sql, payload, '$.runId')}
    AND ${validTime(sql, recordedAt)})
`

const isCleanInputAccepted = (
  sql: SqlClient.SqlClient,
  payload: Statement.Fragment,
  recordedAt: Statement.Fragment,
) => sql`
  (json_valid(${payload}) AND json_extract(${payload}, '$._tag') = 'InputAccepted'
    AND ${nonEmptyText(sql, payload, '$.runId')}
    AND ${nonEmptyText(sql, payload, '$.inputId')}
    AND ${validTime(sql, recordedAt)})
`

const isCleanTaskEvent = (
  sql: SqlClient.SqlClient,
  payload: Statement.Fragment,
  recordedAt: Statement.Fragment,
) => sql`
  (json_valid(${payload}) AND ${validTime(sql, recordedAt)} AND ${nonEmptyText(sql, payload, '$.runId')} AND (
    (json_extract(${payload}, '$._tag') = 'TaskDelegated'
      AND ${nonEmptyText(sql, payload, '$.toolCallId')}
      AND ${nonEmptyText(sql, payload, '$.worker')}
      AND ${nonEmptyText(sql, payload, '$.task')}
      AND json_type(${payload}, '$.settings') IS NULL
      AND json_type(${payload}, '$.account') IS NULL)
    OR (json_extract(${payload}, '$._tag') = 'TaskFinished'
      AND ${nonEmptyText(sql, payload, '$.toolCallId')})
  ))
`

const isCleanLifecycle = (
  sql: SqlClient.SqlClient,
  payload: Statement.Fragment,
  recordedAt: Statement.Fragment,
) => sql`
  (CASE WHEN ${isCleanRunEnded(sql, payload, recordedAt)}
    OR ${isCleanRunCancelled(sql, payload, recordedAt)}
    OR ${isCleanInputAccepted(sql, payload, recordedAt)}
    OR ${isCleanTaskEvent(sql, payload, recordedAt)} THEN 1 ELSE 0 END)
`

export const workspaceStateTriggers = [
  'thread_workspace_state_insert_other',
  'thread_workspace_state_insert_lifecycle',
  'thread_workspace_state_delete',
  'thread_workspace_state_update',
] as const

const insertTriggers = workspaceStateTriggers.slice(0, 2)

const triggerVersions = ['Current', 'Released', 'Previous'] as const

type TriggerVersion = (typeof triggerVersions)[number]

const expectedTriggers = Function.memoize((sql: SqlClient.SqlClient) =>
  triggerVersions.map((version) => ({
    version,
    triggers: workspaceTriggerStatements(sql, version).map((statement) =>
      statement.compile()[0].trim(),
    ),
  })),
)

const savedVersion = (sql: SqlClient.SqlClient) =>
  sql`
    SELECT sql AS definition FROM sqlite_schema
    WHERE (type = 'table' AND name = 'thread_workspace_state')
      OR (type = 'index' AND name = ${workspaceWaitIndex})
      OR (type = 'trigger' AND tbl_name = 'thread_events' AND name IN ${sql.in(workspaceStateTriggers)})
  `.pipe(
    Effect.map((rows): TriggerVersion | undefined => {
      const definitions = new Set(rows.map(({ definition }) => definition))

      return rows.length === workspaceStateTriggers.length + 2
        ? expectedTriggers(sql).find(({ triggers }) =>
            triggers.every((expected) => definitions.has(expected)),
          )?.version
        : undefined
    }),
  )

export const workspaceStateReady = (sql: SqlClient.SqlClient) =>
  Effect.map(savedVersion(sql), (version) => version === 'Current')

const firstAcceptedTitleLookup = (
  sql: SqlClient.SqlClient,
  threadId: Statement.Fragment,
  acceptedSequence: Statement.Fragment = sql`(
        SELECT sequence FROM thread_events INDEXED BY thread_events_lifecycle
        WHERE thread_id = ${threadId} AND ${isLifecycle(sql, sql`payload`)}
          AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag') = 'InputAccepted' END
        ORDER BY sequence LIMIT 1
      )`,
) => sql`
  (SELECT json_extract(q.payload, '$.text')
    FROM thread_events a, thread_events q INDEXED BY thread_events_input_receipt
    WHERE a.thread_id = ${threadId}
      AND a.sequence = ${acceptedSequence}
      AND q.thread_id = ${threadId} AND ${isReceipt(sql, sql`q.payload`)}
      AND json_extract(q.payload, '$.inputId') = CASE WHEN json_valid(a.payload) THEN json_extract(a.payload, '$.inputId') END
      AND q.sequence < a.sequence
      AND json_extract(q.payload, '$._tag') = 'InputQueued'
      AND json_type(q.payload, '$.text') = 'text'
    ORDER BY q.sequence LIMIT 1)
`

const backfillSql = (sql: SqlClient.SqlClient) => sql`
    WITH RECURSIVE distinct_threads(thread_id) AS (
      SELECT MIN(thread_id) FROM thread_events
      UNION ALL
      SELECT (SELECT MIN(thread_id) FROM thread_events WHERE thread_id > dt.thread_id)
      FROM distinct_threads dt WHERE dt.thread_id IS NOT NULL
    ),
    latest_event AS MATERIALIZED (
      SELECT
        dt.thread_id,
        (SELECT sequence FROM thread_events
          WHERE thread_id = dt.thread_id ORDER BY sequence DESC LIMIT 1) AS last_sequence,
        (SELECT ${safeTime(sql, sql`recorded_at`)} FROM thread_events
          WHERE thread_id = dt.thread_id ORDER BY sequence DESC LIMIT 1) AS last_activity_at,
        (SELECT sequence FROM thread_events INDEXED BY thread_events_lifecycle
          WHERE thread_id = dt.thread_id AND ${runEvent(sql, sql`payload`)}
          ORDER BY sequence DESC LIMIT 1) AS last_lifecycle_seq,
        (SELECT sequence FROM thread_events INDEXED BY thread_events_lifecycle
          WHERE thread_id = dt.thread_id AND ${runEvent(sql, sql`payload`)}
            AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag') = 'InputAccepted' END
          ORDER BY sequence LIMIT 1) AS first_accepted_seq
      FROM distinct_threads dt
      WHERE dt.thread_id IS NOT NULL
    ),
    enriched AS (
      SELECT
        le.thread_id,
        le.last_sequence,
        le.last_activity_at,
        le.last_lifecycle_seq,
        le.first_accepted_seq,
        (SELECT sequence FROM thread_events INDEXED BY thread_events_lifecycle
          WHERE thread_id = le.thread_id AND sequence < le.last_lifecycle_seq
            AND ${runEvent(sql, sql`payload`)}
            AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag') IN ('RunEnded', 'RunCancelled') END
          ORDER BY sequence DESC LIMIT 1) AS prev_end_seq,
        (SELECT payload FROM thread_events
          WHERE thread_id = le.thread_id AND sequence = le.last_lifecycle_seq) AS last_payload,
        (SELECT recorded_at FROM thread_events
          WHERE thread_id = le.thread_id AND sequence = le.last_lifecycle_seq) AS last_recorded_at,
        ${firstAcceptedTitleLookup(sql, sql`le.thread_id`, sql`le.first_accepted_seq`)} AS derived_title
      FROM latest_event le
    ),
    run_checked AS (
      SELECT
        en.*,
        NOT EXISTS (
          SELECT 1 FROM thread_events INDEXED BY thread_events_lifecycle
          WHERE thread_id = en.thread_id
            AND sequence > COALESCE(en.prev_end_seq, 0)
            AND ${runEvent(sql, sql`payload`)}
            AND ${isCleanLifecycle(sql, sql`payload`, sql`recorded_at`)} IS NOT 1
        ) AS run_clean,
        CASE WHEN en.last_lifecycle_seq IS NOT NULL AND json_valid(en.last_payload) THEN
          json_extract(en.last_payload, '$.runId')
        END AS last_run_id
      FROM enriched en
    )
    INSERT INTO thread_workspace_state (
      thread_id, last_sequence, last_activity_at, derived_title, title_checked,
      settled_kind, completed_sequence, run_started_at, last_run_id, clean_run, last_terminal
    )
    SELECT
      rc.thread_id,
      rc.last_sequence,
      rc.last_activity_at,
      rc.derived_title,
      CASE WHEN rc.first_accepted_seq IS NOT NULL THEN 1 ELSE 0 END,
      CASE
        WHEN rc.last_lifecycle_seq IS NULL THEN 'Idle'
        WHEN rc.run_clean = 1 AND ${isCleanRunEnded(sql, sql`rc.last_payload`, sql`rc.last_recorded_at`)} THEN 'Done'
        WHEN rc.run_clean = 1 AND ${isCleanRunCancelled(sql, sql`rc.last_payload`, sql`rc.last_recorded_at`)} THEN 'Idle'
        ELSE 'Active'
      END,
      CASE
        WHEN rc.run_clean = 1 AND ${isCleanRunEnded(sql, sql`rc.last_payload`, sql`rc.last_recorded_at`)} THEN rc.last_lifecycle_seq
        ELSE NULL
      END,
      (
        SELECT ${safeTime(sql, sql`recorded_at`)} FROM thread_events INDEXED BY thread_events_lifecycle
        WHERE thread_id = rc.thread_id AND sequence > COALESCE(rc.prev_end_seq, 0)
          AND ${runEvent(sql, sql`payload`)}
          AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag') = 'InputAccepted' AND json_extract(payload, '$.runId') = rc.last_run_id END
        ORDER BY sequence LIMIT 1
      ),
      rc.last_run_id,
      rc.run_clean,
      CASE WHEN rc.last_lifecycle_seq IS NULL THEN 1 ELSE ${isTerminal(sql, sql`rc.last_payload`)} END
    FROM run_checked rc
  `

const queuedTitleLookup = (sql: SqlClient.SqlClient) => sql`
  (SELECT json_extract(q.payload, '$.text') FROM thread_events q INDEXED BY thread_events_input_receipt
    WHERE q.thread_id = NEW.thread_id AND ${isReceipt(sql, sql`q.payload`)}
      AND json_extract(q.payload, '$.inputId') = json_extract(NEW.payload, '$.inputId')
      AND q.sequence < NEW.sequence
      AND json_extract(q.payload, '$._tag') = 'InputQueued'
      AND json_type(q.payload, '$.text') = 'text'
    ORDER BY q.sequence LIMIT 1)
`

const resetThreadState = (sql: SqlClient.SqlClient, id: Statement.Fragment) => sql`
  DELETE FROM thread_workspace_state WHERE thread_id = ${id};
  INSERT INTO thread_workspace_state (
    thread_id, last_sequence, last_activity_at, derived_title, title_checked,
    settled_kind, completed_sequence, run_started_at, last_run_id, clean_run, last_terminal
  )
  SELECT
    ${id},
    sequence,
    ${safeTime(sql, sql`recorded_at`)},
    NULL,
    0,
    'Active',
    NULL,
    NULL,
    NULL,
    0,
    0
  FROM thread_events
  WHERE thread_id = ${id}
  ORDER BY sequence DESC LIMIT 1;
`

export const workspaceTriggerStatements = (sql: SqlClient.SqlClient, version: TriggerVersion) => {
  const newPayload = sql`NEW.payload`
  const newTime = sql`NEW.recorded_at`
  const newSafeTime = safeTime(sql, newTime)
  const cleanEnd = isCleanRunEnded(sql, newPayload, newTime)
  const cleanCancel = isCleanRunCancelled(sql, newPayload, newTime)
  const cleanAccept = isCleanInputAccepted(sql, newPayload, newTime)
  const cleanLifecycle = isCleanLifecycle(sql, newPayload, newTime)
  const terminal = isTerminal(sql, newPayload)
  const newRunId = sql`CASE WHEN json_valid(NEW.payload) THEN json_extract(NEW.payload, '$.runId') END`

  const update =
    version !== 'Previous'
      ? {
          lifecycle: sql.literal(version === 'Current' ? insertedRunEvent : insertedLifecycle),
          accepted: sql`excluded.title_checked = 1`,
          settled: sql`WHEN thread_workspace_state.last_terminal = 1 OR thread_workspace_state.clean_run = 1 THEN excluded.settled_kind`,
          completed: sql`(thread_workspace_state.last_terminal = 1 OR thread_workspace_state.clean_run = 1) THEN excluded.completed_sequence`,
          ended: sql`excluded.settled_kind <> 'Active'`,
          startedAt: sql`excluded.run_started_at`,
          runId: sql`excluded.last_run_id`,
          clean: sql`excluded.clean_run`,
          terminal: sql`excluded.last_terminal`,
        }
      : {
          lifecycle: isLifecycle(sql, newPayload),
          accepted: cleanAccept,
          settled: sql`WHEN ${cleanEnd} AND (thread_workspace_state.last_terminal = 1 OR thread_workspace_state.clean_run = 1) THEN 'Done'
          WHEN ${cleanCancel} AND (thread_workspace_state.last_terminal = 1 OR thread_workspace_state.clean_run = 1) THEN 'Idle'`,
          completed: sql`${cleanEnd} AND (thread_workspace_state.last_terminal = 1 OR thread_workspace_state.clean_run = 1) THEN NEW.sequence`,
          ended: sql`${cleanEnd} OR ${cleanCancel}`,
          startedAt: newSafeTime,
          runId: newRunId,
          clean: cleanLifecycle,
          terminal,
        }

  return [
    sql`
    CREATE TRIGGER thread_workspace_state_insert_other AFTER INSERT ON thread_events
    WHEN ${update.lifecycle} IS NOT 1
    BEGIN
      INSERT INTO thread_workspace_state (
        thread_id, last_sequence, last_activity_at, derived_title, title_checked,
        settled_kind, completed_sequence, run_started_at, last_run_id, clean_run, last_terminal
      )
      VALUES (NEW.thread_id, NEW.sequence, ${newSafeTime}, NULL, 0, 'Idle', NULL, NULL, NULL, 1, 1)
      ON CONFLICT (thread_id) DO UPDATE SET
        last_sequence = CASE WHEN NEW.sequence >= thread_workspace_state.last_sequence THEN NEW.sequence ELSE thread_workspace_state.last_sequence END,
        last_activity_at = CASE WHEN NEW.sequence >= thread_workspace_state.last_sequence THEN excluded.last_activity_at ELSE thread_workspace_state.last_activity_at END,
        derived_title = CASE
          WHEN NEW.sequence < thread_workspace_state.last_sequence
            AND thread_workspace_state.title_checked = 1
            AND json_valid(NEW.payload)
            AND json_extract(NEW.payload, '$._tag') = 'InputQueued'
          THEN ${firstAcceptedTitleLookup(sql, sql`NEW.thread_id`)}
          ELSE thread_workspace_state.derived_title
        END;
    END
  `,

    sql`
    CREATE TRIGGER thread_workspace_state_insert_lifecycle AFTER INSERT ON thread_events
    WHEN ${update.lifecycle} = 1
    BEGIN
      INSERT INTO thread_workspace_state (
        thread_id, last_sequence, last_activity_at, derived_title, title_checked,
        settled_kind, completed_sequence, run_started_at, last_run_id, clean_run, last_terminal
      )
      VALUES (
        NEW.thread_id,
        NEW.sequence,
        ${newSafeTime},
        CASE
          WHEN ${cleanAccept}
            AND NOT EXISTS (SELECT 1 FROM thread_workspace_state s WHERE s.thread_id = NEW.thread_id)
          THEN ${queuedTitleLookup(sql)}
          ELSE NULL
        END,
        CASE WHEN ${cleanAccept} THEN 1 ELSE 0 END,
        CASE
          WHEN ${cleanEnd} THEN 'Done'
          WHEN ${cleanCancel} THEN 'Idle'
          ELSE 'Active'
        END,
        CASE WHEN ${cleanEnd} THEN NEW.sequence ELSE NULL END,
        CASE WHEN ${cleanAccept} THEN ${newSafeTime} ELSE NULL END,
        ${newRunId},
        ${cleanLifecycle},
        ${terminal}
      )
      ON CONFLICT (thread_id) DO UPDATE SET
        last_sequence = CASE WHEN NEW.sequence >= thread_workspace_state.last_sequence THEN NEW.sequence ELSE thread_workspace_state.last_sequence END,
        last_activity_at = CASE WHEN NEW.sequence >= thread_workspace_state.last_sequence THEN excluded.last_activity_at ELSE thread_workspace_state.last_activity_at END,
        derived_title = CASE
          WHEN NEW.sequence <= thread_workspace_state.last_sequence THEN ${firstAcceptedTitleLookup(sql, sql`NEW.thread_id`)}
          WHEN thread_workspace_state.title_checked = 0 AND ${update.accepted} THEN ${queuedTitleLookup(sql)}
          ELSE thread_workspace_state.derived_title
        END,
        title_checked = CASE
          WHEN NEW.sequence <= thread_workspace_state.last_sequence THEN
            CASE WHEN EXISTS (
              SELECT 1 FROM thread_events INDEXED BY thread_events_lifecycle
              WHERE thread_id = NEW.thread_id AND ${isLifecycle(sql, sql`payload`)}
                AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag') = 'InputAccepted' END
            ) THEN 1 ELSE 0 END
          WHEN ${update.accepted} THEN 1
          ELSE thread_workspace_state.title_checked
        END,
        settled_kind = CASE
          WHEN NEW.sequence <= thread_workspace_state.last_sequence THEN 'Active'
          ${update.settled}
          ELSE 'Active'
        END,
        completed_sequence = CASE
          WHEN NEW.sequence > thread_workspace_state.last_sequence AND ${update.completed}
          ELSE NULL
        END,
        run_started_at = CASE
          WHEN NEW.sequence <= thread_workspace_state.last_sequence THEN NULL
          WHEN ${update.ended} THEN
            CASE WHEN thread_workspace_state.last_terminal = 0 AND thread_workspace_state.last_run_id = ${update.runId} THEN thread_workspace_state.run_started_at ELSE NULL END
          WHEN ${update.accepted} THEN
            CASE WHEN thread_workspace_state.last_terminal = 1 OR thread_workspace_state.last_run_id IS NOT ${update.runId} THEN ${update.startedAt} ELSE thread_workspace_state.run_started_at END
          ELSE thread_workspace_state.run_started_at
        END,
        last_run_id = CASE
          WHEN NEW.sequence <= thread_workspace_state.last_sequence THEN NULL
          WHEN ${update.ended} OR ${update.accepted} THEN ${update.runId}
          ELSE thread_workspace_state.last_run_id
        END,
        clean_run = CASE
          WHEN NEW.sequence <= thread_workspace_state.last_sequence THEN 0
          WHEN ${update.clean} = 1 THEN
            CASE WHEN thread_workspace_state.last_terminal = 1 THEN 1 ELSE thread_workspace_state.clean_run END
          ELSE 0
        END,
        last_terminal = CASE
          WHEN NEW.sequence <= thread_workspace_state.last_sequence THEN 0
          ELSE ${update.terminal}
        END;
    END
  `,

    sql`
    CREATE TRIGGER thread_workspace_state_delete AFTER DELETE ON thread_events
    BEGIN ${resetThreadState(sql, sql`OLD.thread_id`)} END
  `,

    sql`
    CREATE TRIGGER thread_workspace_state_update AFTER UPDATE OF thread_id, sequence, payload, recorded_at ON thread_events
    BEGIN ${resetThreadState(sql, sql`OLD.thread_id`)} ${resetThreadState(sql, sql`NEW.thread_id`)} END
  `,
  ]
}

const hidesResult = (sql: SqlClient.SqlClient) =>
  Effect.map(
    sql`
      SELECT 1 FROM thread_workspace_state w
      WHERE w.settled_kind = 'Idle' AND w.last_run_id IS NOT NULL AND (
        SELECT CASE WHEN json_valid(payload) THEN json_type(payload, '$.afterEnd') END
        FROM thread_events INDEXED BY thread_events_lifecycle
        WHERE thread_id = w.thread_id AND ${isLifecycle(sql, sql`payload`)}
        ORDER BY sequence DESC LIMIT 1
      ) IS NOT NULL
      LIMIT 1
    `,
    (rows) => rows.length > 0,
  )

export const installWorkspaceState = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  yield* installWorkspaceWaitIndex(sql)

  const version = yield* savedVersion(sql)

  if (version === 'Current') {
    return
  }

  const keepsState = version !== undefined && !(yield* hidesResult(sql))
  const replaced = keepsState ? insertTriggers : workspaceStateTriggers

  for (const trigger of replaced) {
    yield* sql`DROP TRIGGER IF EXISTS ${sql(trigger)}`
  }

  const created = workspaceTriggerStatements(sql, 'Current').slice(0, replaced.length)

  if (keepsState) {
    yield* Effect.forEach(created, (statement) => statement, { discard: true })

    return
  }

  yield* sql`DROP TABLE IF EXISTS thread_workspace_state`

  yield* sql`
    CREATE TABLE thread_workspace_state (
      thread_id TEXT PRIMARY KEY,
      last_sequence INTEGER NOT NULL,
      last_activity_at INTEGER,
      derived_title TEXT,
      title_checked INTEGER NOT NULL DEFAULT 0,
      settled_kind TEXT NOT NULL,
      completed_sequence INTEGER,
      run_started_at INTEGER,
      last_run_id TEXT,
      clean_run INTEGER NOT NULL DEFAULT 1,
      last_terminal INTEGER NOT NULL DEFAULT 1
    ) WITHOUT ROWID
  `

  yield* backfillSql(sql)

  yield* Effect.forEach(created, (statement) => statement, { discard: true })
})
