import type { Database } from 'bun:sqlite'

import { ThreadId } from '@harness/contracts/ids'
import { ThreadSequence } from '@harness/contracts/thread-event'
import { Effect, Function, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'

import { eventTagCases } from './thread-event-filters.ts'

const taskTags = ['TaskDelegated', 'WorkerMessaged', 'TaskAsked', 'TaskFinished'] as const
const stopTags = ['RunEnded', 'RunCancelled'] as const

const tasks = taskTags.map((tag) => `'${tag}'`).join(', ')
const stops = stopTags.map((tag) => `'${tag}'`).join(', ')

export const workerProgressPredicate = `
  CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag')
    IN (${tasks}, 'QuestionAsked', ${stops}, 'RunPaused') END
`

export const workerProgress = (sql: SqlClient.SqlClient) => sql.literal(workerProgressPredicate)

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

const changesRun = (payload: 'payload' | 'NEW.payload' | 'OLD.payload') => `
  CASE WHEN json_valid(${payload}) THEN
    CASE json_extract(${payload}, '$._tag') ${eventTagCases([...taskTags, ...stopTags])} ELSE 0 END
  END
`

const refreshRun = (id: 'NEW.thread_id' | 'OLD.thread_id') => `
  DELETE FROM thread_open_task_runs WHERE thread_id = ${id};
  INSERT INTO thread_open_task_runs (thread_id)
  SELECT ${id} WHERE (
    SELECT json_extract(payload, '$._tag') FROM thread_events
    WHERE thread_id = ${id} AND ${workerProgressPredicate}
      AND ${changesRun('payload')}
    ORDER BY sequence DESC LIMIT 1
  ) IN (${tasks});
`

const inserted = changesRun('NEW.payload')
const deleted = changesRun('OLD.payload')
const refreshNew = refreshRun('NEW.thread_id')
const refreshOld = refreshRun('OLD.thread_id')

const triggers = [
  {
    name: 'thread_open_task_insert',
    sql: `CREATE TRIGGER thread_open_task_insert AFTER INSERT ON thread_events
      WHEN ${inserted}
      BEGIN ${refreshNew} END`,
  },
  {
    name: 'thread_open_task_delete',
    sql: `CREATE TRIGGER thread_open_task_delete AFTER DELETE ON thread_events
      WHEN ${deleted}
      BEGIN ${refreshOld} END`,
  },
  {
    name: 'thread_open_task_update',
    sql: `CREATE TRIGGER thread_open_task_update AFTER UPDATE OF thread_id, sequence, payload ON thread_events
      WHEN ${deleted} OR ${inserted}
      BEGIN ${refreshOld} ${refreshNew} END`,
  },
]

type Definition = { readonly name: string; readonly sql: string }

const projectionSql = `
  SELECT name, sql FROM sqlite_schema
  WHERE (type = 'table' AND name = 'thread_open_task_runs')
    OR (type = 'trigger' AND tbl_name = 'thread_events' AND name IN (${triggers.map(({ name }) => `'${name}'`).join(', ')}))
`

const projectionState = (rows: ReadonlyArray<Definition>) => {
  if (rows.length === 0) {
    return 'Missing'
  }

  const existing = new Map(rows.map(({ name, sql }) => [name, sql]))

  return existing.has('thread_open_task_runs') &&
    triggers.every((trigger) => existing.get(trigger.name) === trigger.sql)
    ? 'Ready'
    : 'Partial'
}

export const taskProjectionState = (sql: SqlClient.SqlClient) =>
  sql.unsafe<Definition>(projectionSql).pipe(Effect.map(projectionState))

export const workerTaskProjection = (db: Database) =>
  projectionState(db.query<Definition, []>(projectionSql).all())

export const installOpenTaskRuns = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  if ((yield* taskProjectionState(sql)) === 'Ready') {
    return
  }

  for (const trigger of triggers) {
    yield* sql`DROP TRIGGER IF EXISTS ${sql(trigger.name)}`
  }

  yield* sql`DROP TABLE IF EXISTS thread_open_task_runs`

  yield* sql`
    CREATE TABLE thread_open_task_runs (thread_id TEXT PRIMARY KEY) WITHOUT ROWID
  `

  yield* sql`INSERT INTO thread_open_task_runs (thread_id) ${openThreads(sql)}`

  for (const trigger of triggers) {
    yield* sql.unsafe(trigger.sql)
  }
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
