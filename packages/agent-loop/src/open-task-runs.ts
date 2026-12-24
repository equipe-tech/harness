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
  CASE WHEN json_valid(payload) THEN
    CASE json_extract(payload, '$._tag') ${eventTagCases([...taskTags, 'QuestionAsked', ...stopTags, 'RunPaused'])} ELSE 0 END
  END
`

const previousWorkerProgress = `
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

type Payload = 'payload' | 'NEW.payload' | 'OLD.payload'

type Definition = { readonly name: string; readonly sql: string }

const changesRun = (payload: Payload) => `
  CASE WHEN json_valid(${payload}) THEN
    CASE json_extract(${payload}, '$._tag') ${eventTagCases([...taskTags, ...stopTags])} ELSE 0 END
  END
`

const previousChangesRun = (payload: Payload) => `
  CASE WHEN json_valid(${payload}) THEN json_extract(${payload}, '$._tag')
    IN (${tasks}, ${stops}) END
`

const refreshRun = (id: 'NEW.thread_id' | 'OLD.thread_id', condition: string, progress: string) => `
  DELETE FROM thread_open_task_runs WHERE thread_id = ${id};
  INSERT INTO thread_open_task_runs (thread_id)
  SELECT ${id} WHERE (
    SELECT json_extract(payload, '$._tag') FROM thread_events
    WHERE thread_id = ${id} AND ${progress}
      AND ${condition}
    ORDER BY sequence DESC LIMIT 1
  ) IN (${tasks});
`

const changesOpenRun = `(
  json_extract(NEW.payload, '$._tag') NOT IN (${stops})
    OR EXISTS (SELECT 1 FROM thread_open_task_runs WHERE thread_id = NEW.thread_id)
)`

const insertTaskChange = `
  DELETE FROM thread_open_task_runs
  WHERE thread_id = NEW.thread_id AND json_extract(NEW.payload, '$._tag') IN (${stops});
  INSERT INTO thread_open_task_runs (thread_id)
  SELECT NEW.thread_id WHERE json_extract(NEW.payload, '$._tag') NOT IN (${stops})
  ON CONFLICT (thread_id) DO NOTHING;
`

const taskTriggers = (version: 'Current' | 'Covering' | 'Previous'): ReadonlyArray<Definition> => {
  const change = version !== 'Previous' ? changesRun : previousChangesRun
  const indent = ' '.repeat(version !== 'Previous' ? 6 : 4)
  const inserted = change('NEW.payload')
  const deleted = change('OLD.payload')
  const progress = version === 'Current' ? workerProgressPredicate : previousWorkerProgress
  const refreshNew = refreshRun('NEW.thread_id', change('payload'), progress)
  const refreshOld = refreshRun('OLD.thread_id', change('payload'), progress)

  const trigger = (name: string, action: string, condition: string, body: string) => ({
    name,
    sql: `CREATE TRIGGER ${name} AFTER ${action} ON thread_events
${indent}WHEN ${condition}
${indent}BEGIN ${body} END`,
  })

  return [
    version === 'Current'
      ? trigger(
          'thread_open_task_insert',
          'INSERT',
          `${inserted} AND ${changesOpenRun} AND NOT EXISTS (
            SELECT 1 FROM thread_events
            WHERE thread_id = NEW.thread_id AND sequence > NEW.sequence
              AND ${progress} AND ${change('payload')}
          )`,
          insertTaskChange,
        )
      : trigger('thread_open_task_insert', 'INSERT', inserted, refreshNew),
    trigger('thread_open_task_delete', 'DELETE', deleted, refreshOld),
    trigger(
      'thread_open_task_update',
      'UPDATE OF thread_id, sequence, payload',
      `${deleted} OR ${inserted}`,
      `${refreshOld} ${refreshNew}`,
    ),
  ]
}

const triggers = taskTriggers('Current')
const coveringTriggers = taskTriggers('Covering')
export const previousTaskTriggers = taskTriggers('Previous')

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

  const matches = (expected: ReadonlyArray<Definition>) =>
    expected.every((trigger) => existing.get(trigger.name) === trigger.sql)

  return existing.has('thread_open_task_runs') &&
    (matches(triggers) || matches(coveringTriggers) || matches(previousTaskTriggers))
    ? 'Ready'
    : 'Partial'
}

export const taskProjectionState = (sql: SqlClient.SqlClient) =>
  sql.unsafe<Definition>(projectionSql).pipe(Effect.map(projectionState))

export const workerTaskProjection = (db: Database) =>
  projectionState(db.query<Definition, []>(projectionSql).all())

export const installOpenTaskRuns = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  upgrade: boolean,
) {
  const ready = (yield* taskProjectionState(sql)) === 'Ready'

  if (ready && !upgrade) {
    return
  }

  for (const trigger of triggers) {
    yield* sql`DROP TRIGGER IF EXISTS ${sql(trigger.name)}`
  }

  if (!ready) {
    yield* sql`DROP TABLE IF EXISTS thread_open_task_runs`

    yield* sql`
    CREATE TABLE thread_open_task_runs (thread_id TEXT PRIMARY KEY) WITHOUT ROWID
  `

    yield* sql`INSERT INTO thread_open_task_runs (thread_id) ${openThreads(sql)}`
  }

  for (const trigger of triggers) {
    yield* sql.unsafe(trigger.sql)
  }
})

export const workerProgressIndex = 'thread_events_worker_progress_by_tag'

export const lifecycleIndex = 'thread_events_lifecycle_by_tag'

export const priorTaskIndexes = [
  'thread_events_task_waits',
  'thread_events_task_progress',
  'thread_events_worker_progress',
]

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
              ${projected ? sql`INDEXED BY thread_events_worker_progress_by_tag` : sql``}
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
