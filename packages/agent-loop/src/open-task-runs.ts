import { ThreadId } from '@harness/contracts/ids'
import { ThreadSequence } from '@harness/contracts/thread-event'
import { Effect, Function, Schema } from 'effect'
import type { SqlClient, Statement } from 'effect/sql'

const tasks = "'TaskDelegated', 'WorkerMessaged', 'TaskAsked', 'TaskFinished'"
const stops = "'RunEnded', 'RunCancelled'"

export const workerProgress = (sql: SqlClient.SqlClient) => sql`
  CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag')
    IN (${sql.literal(tasks)}, 'QuestionAsked', ${sql.literal(stops)}, 'RunPaused') END
`

const openThreads = (sql: SqlClient.SqlClient) => sql`
  SELECT thread_id FROM thread_events
  WHERE ${workerProgress(sql)}
  GROUP BY thread_id
  HAVING MAX(CASE WHEN json_extract(payload, '$._tag') IN (${sql.literal(tasks)}) THEN sequence END)
    > MAX(CASE WHEN json_extract(payload, '$._tag') IN (${sql.literal(stops)}) THEN sequence ELSE 0 END)
`

const openTaskRuns = (sql: SqlClient.SqlClient, projected: boolean) => sql`
  SELECT open.thread_id AS threadId, (
    SELECT sequence FROM thread_events WHERE thread_id = open.thread_id
    ORDER BY sequence DESC LIMIT 1
  ) AS sequence
  FROM ${projected ? sql`thread_open_task_runs` : sql`(${openThreads(sql)})`} open
  ORDER BY open.thread_id
`

const triggers = ['thread_open_task_insert', 'thread_open_task_delete', 'thread_open_task_update']

export const taskProjectionState = (sql: SqlClient.SqlClient) =>
  sql`
    SELECT name FROM sqlite_schema
    WHERE (type = 'table' AND name = 'thread_open_task_runs')
      OR (type = 'trigger' AND tbl_name = 'thread_events' AND name IN ${sql.in(triggers)})
  `.pipe(
    Effect.map((rows) => {
      if (rows.length === 0) {
        return 'Missing'
      }

      return rows.length === triggers.length + 1 ? 'Ready' : 'Partial'
    }),
  )

const changesRun = (sql: SqlClient.SqlClient, payload: Statement.Fragment) => sql`
  CASE WHEN json_valid(${payload}) THEN json_extract(${payload}, '$._tag')
    IN (${sql.literal(tasks)}, ${sql.literal(stops)}) END
`

const refreshRun = (sql: SqlClient.SqlClient, id: Statement.Fragment) => sql`
  DELETE FROM thread_open_task_runs WHERE thread_id = ${id};
  INSERT INTO thread_open_task_runs (thread_id)
  SELECT ${id} WHERE (
    SELECT json_extract(payload, '$._tag') FROM thread_events
    WHERE thread_id = ${id} AND ${workerProgress(sql)}
      AND ${changesRun(sql, sql`payload`)}
    ORDER BY sequence DESC LIMIT 1
  ) IN (${sql.literal(tasks)});
`

export const installOpenTaskRuns = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  if ((yield* taskProjectionState(sql)) === 'Ready') {
    return
  }

  for (const trigger of triggers) {
    yield* sql`DROP TRIGGER IF EXISTS ${sql(trigger)}`
  }

  yield* sql`DROP TABLE IF EXISTS thread_open_task_runs`

  yield* sql`
    CREATE TABLE thread_open_task_runs (thread_id TEXT PRIMARY KEY) WITHOUT ROWID
  `

  yield* sql`INSERT INTO thread_open_task_runs (thread_id) ${openThreads(sql)}`

  const inserted = changesRun(sql, sql`NEW.payload`)
  const deleted = changesRun(sql, sql`OLD.payload`)
  const refreshNew = refreshRun(sql, sql`NEW.thread_id`)
  const refreshOld = refreshRun(sql, sql`OLD.thread_id`)

  yield* sql`
    CREATE TRIGGER thread_open_task_insert AFTER INSERT ON thread_events
    WHEN ${inserted}
    BEGIN ${refreshNew} END
  `

  yield* sql`
    CREATE TRIGGER thread_open_task_delete AFTER DELETE ON thread_events
    WHEN ${deleted}
    BEGIN ${refreshOld} END
  `

  yield* sql`
    CREATE TRIGGER thread_open_task_update AFTER UPDATE OF thread_id, sequence, payload ON thread_events
    WHEN ${deleted} OR ${inserted}
    BEGIN ${refreshOld} ${refreshNew} END
  `
})

export const workerProgressIndex = 'thread_events_worker_progress'

export const lifecycleIndex = 'thread_events_lifecycle'

const priorTaskIndexes = ['thread_events_task_waits', 'thread_events_task_progress']

const taskIndexes = [workerProgressIndex, ...priorTaskIndexes]

export const eventIndexes = (sql: SqlClient.SqlClient, names: ReadonlyArray<string>) =>
  sql<{ readonly name: string; readonly outdated: number }>`
    SELECT i.name, i.name IN (${workerProgressIndex}, ${lifecycleIndex}) AND NOT EXISTS (
      SELECT 1 FROM pragma_index_info(i.name) WHERE name = 'payload'
    ) AS outdated
    FROM sqlite_schema i WHERE i.type = 'index' AND i.name IN ${sql.in(names)}
  `

const TaskProgress = Schema.Struct({ threadId: ThreadId, sequence: ThreadSequence })

const decodeRows = Schema.decodeUnknownExit(Schema.Array(TaskProgress))

export const decodeTaskProgress = Function.memoize((rows: ReadonlyArray<unknown>) =>
  decodeRows(rows),
)

export const taskProgress = (
  sql: SqlClient.SqlClient,
  threads: ReadonlyArray<ThreadId> | null,
  projected: boolean,
) => {
  const query =
    threads === null
      ? openTaskRuns(sql, projected)
      : sql`
          WITH progress AS MATERIALIZED (
            SELECT worker.value AS threadId, (
              SELECT sequence FROM thread_events
              ${projected ? sql`INDEXED BY thread_events_worker_progress` : sql``}
              WHERE thread_id = worker.value AND ${workerProgress(sql)}
              ORDER BY sequence DESC LIMIT 1
            ) AS sequence
            FROM json_each(${JSON.stringify(threads)}) worker GROUP BY worker.value
          )
          SELECT threadId, sequence FROM progress WHERE sequence IS NOT NULL ORDER BY threadId
        `

  return Effect.flatMap(query, decodeRows)
}

export const projectedTasks = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threads: ReadonlyArray<ThreadId> | null,
) {
  const indexes = yield* eventIndexes(sql, taskIndexes)
  const projection = yield* taskProjectionState(sql)

  if (indexes.length === 0 && projection === 'Missing') {
    return []
  }

  const current = indexes.some(({ name, outdated }) => name === workerProgressIndex && !outdated)

  return current && projection === 'Ready' ? yield* taskProgress(sql, threads, true) : null
})
