import type { Database } from 'bun:sqlite'

import { ThreadId } from '@harness/contracts/ids'
import { ThreadSequence } from '@harness/contracts/thread-event'
import { Effect, Function, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'

import { eventTagCases, storedTagIn } from './thread-event-filters.ts'

const taskTags = ['TaskDelegated', 'WorkerMessaged', 'TaskAsked', 'TaskFinished'] as const
const stopTags = ['RunEnded', 'RunCancelled'] as const

const tasks = taskTags.map((tag) => `'${tag}'`).join(', ')
const stops = stopTags.map((tag) => `'${tag}'`).join(', ')

export const workerProgressIndex = 'thread_events_worker_progress_case'

const replacedProgressIndex = 'thread_events_worker_progress'

type ProgressIndex = typeof workerProgressIndex | typeof replacedProgressIndex

const workerProgressPredicate = storedTagIn([
  ...taskTags,
  'QuestionAsked',
  ...stopTags,
  'RunPaused',
])

const replacedProgressPredicate = `
  CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag')
    IN (${tasks}, 'QuestionAsked', ${stops}, 'RunPaused') END
`

export const workerProgress = (sql: SqlClient.SqlClient) => sql.literal(workerProgressPredicate)

const progressPredicate = (index?: ProgressIndex) =>
  index === replacedProgressIndex ? replacedProgressPredicate : workerProgressPredicate

const openThreads = (index?: ProgressIndex) => `
  SELECT thread_id FROM thread_events
  WHERE ${progressPredicate(index)}
  GROUP BY thread_id
  HAVING MAX(CASE WHEN json_extract(payload, '$._tag') IN (${tasks}) THEN sequence END)
    > MAX(CASE WHEN json_extract(payload, '$._tag') IN (${stops}) THEN sequence ELSE 0 END)
`

export const openTaskRunsSql = (projected: boolean, index?: ProgressIndex) => `
  SELECT open.thread_id AS threadId, (
    SELECT sequence FROM thread_events WHERE thread_id = open.thread_id
    ORDER BY sequence DESC LIMIT 1
  ) AS sequence
  FROM ${projected ? 'thread_open_task_runs' : `(${openThreads(index)})`} open
  ORDER BY open.thread_id
`

export const threadTaskProgressSql = (index: ProgressIndex | undefined) => `
  WITH progress AS MATERIALIZED (
    SELECT worker.value AS threadId, (
      SELECT sequence FROM thread_events
      WHERE thread_id = worker.value AND ${progressPredicate(index)}
      ORDER BY sequence DESC LIMIT 1
    ) AS sequence
    FROM json_each(?) worker GROUP BY worker.value
  )
  SELECT threadId, sequence FROM progress WHERE sequence IS NOT NULL ORDER BY threadId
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

const refreshRun = (id: 'NEW.thread_id' | 'OLD.thread_id', progress: string, condition: string) => `
  DELETE FROM thread_open_task_runs WHERE thread_id = ${id};
  INSERT INTO thread_open_task_runs (thread_id)
  SELECT ${id} WHERE (
    SELECT json_extract(payload, '$._tag') FROM thread_events
    WHERE thread_id = ${id} AND ${progress}
      AND ${condition}
    ORDER BY sequence DESC LIMIT 1
  ) IN (${tasks});
`

const taskTriggers = (
  change: typeof changesRun,
  progress: string,
  indentation: number,
): ReadonlyArray<Definition> => {
  const indent = ' '.repeat(indentation)
  const inserted = change('NEW.payload')
  const deleted = change('OLD.payload')
  const refreshNew = refreshRun('NEW.thread_id', progress, change('payload'))
  const refreshOld = refreshRun('OLD.thread_id', progress, change('payload'))

  const trigger = (name: string, action: string, condition: string, body: string) => ({
    name,
    sql: `CREATE TRIGGER ${name} AFTER ${action} ON thread_events
${indent}WHEN ${condition}
${indent}BEGIN ${body} END`,
  })

  return [
    trigger('thread_open_task_insert', 'INSERT', inserted, refreshNew),
    trigger('thread_open_task_delete', 'DELETE', deleted, refreshOld),
    trigger(
      'thread_open_task_update',
      'UPDATE OF thread_id, sequence, payload',
      `${deleted} OR ${inserted}`,
      `${refreshOld} ${refreshNew}`,
    ),
  ]
}

const triggers = taskTriggers(changesRun, workerProgressPredicate, 6)

export const replacedTaskTriggers = [
  taskTriggers(changesRun, replacedProgressPredicate, 6),
  taskTriggers(previousChangesRun, replacedProgressPredicate, 4),
]

const projectionSql = `
  SELECT name, sql FROM sqlite_schema
  WHERE (type = 'table' AND name = 'thread_open_task_runs')
    OR (type = 'trigger' AND tbl_name = 'thread_events' AND name IN (${triggers.map(({ name }) => `'${name}'`).join(', ')}))
`

type ProjectionState = 'Missing' | 'Partial' | 'Replaced' | 'Ready'

const projectionState = (rows: ReadonlyArray<Definition>): ProjectionState => {
  if (rows.length === 0) {
    return 'Missing'
  }

  const existing = new Map(rows.map(({ name, sql }) => [name, sql]))

  const matches = (expected: ReadonlyArray<Definition>) =>
    expected.every((trigger) => existing.get(trigger.name) === trigger.sql)

  if (!existing.has('thread_open_task_runs')) {
    return 'Partial'
  }

  if (matches(triggers)) {
    return 'Ready'
  }

  return replacedTaskTriggers.some(matches) ? 'Replaced' : 'Partial'
}

export const taskProjectionState = (sql: SqlClient.SqlClient) =>
  sql.unsafe<Definition>(projectionSql).pipe(Effect.map(projectionState))

export const installOpenTaskRuns = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  const state = yield* taskProjectionState(sql)

  if (state === 'Ready') {
    return
  }

  for (const trigger of triggers) {
    yield* sql`DROP TRIGGER IF EXISTS ${sql(trigger.name)}`
  }

  if (state !== 'Replaced') {
    yield* sql`DROP TABLE IF EXISTS thread_open_task_runs`

    yield* sql`
      CREATE TABLE thread_open_task_runs (thread_id TEXT PRIMARY KEY) WITHOUT ROWID
    `

    yield* sql.unsafe(`INSERT INTO thread_open_task_runs (thread_id) ${openThreads()}`)
  }

  for (const trigger of triggers) {
    yield* sql.unsafe(trigger.sql)
  }
})

export const lifecycleIndex = 'thread_events_lifecycle'

export const replacedIndexes = [
  replacedProgressIndex,
  'thread_events_delivery_settled',
  'thread_events_cell_lifecycle',
]

type EventIndex = { readonly name: string; readonly outdated: number }

const quoted = (names: ReadonlyArray<string>) => names.map((name) => `'${name}'`).join(', ')

const eventIndexesSql = (names: ReadonlyArray<string>) => `
  SELECT i.name, i.name IN (${quoted(replacedIndexes)}) OR (
    i.name IN ('${workerProgressIndex}', '${lifecycleIndex}') AND NOT EXISTS (
    SELECT 1 FROM pragma_index_info(i.name) WHERE name = 'payload'
    )
  ) AS outdated
  FROM sqlite_schema i WHERE i.type = 'index' AND i.name IN (${quoted(names)})
`

export const eventIndexes = (sql: SqlClient.SqlClient, names: ReadonlyArray<string>) =>
  sql.unsafe<EventIndex>(eventIndexesSql(names))

type TaskIndex = { readonly name: ProgressIndex; readonly covering: number }

const taskIndexSql = `
  SELECT i.name, EXISTS (
    SELECT 1 FROM pragma_index_info(i.name) WHERE name = 'payload'
  ) AS covering
  FROM sqlite_schema i WHERE i.type = 'index' AND i.tbl_name = 'thread_events'
    AND i.name IN ('${workerProgressIndex}', '${replacedProgressIndex}')
  ORDER BY i.name = '${workerProgressIndex}' DESC
`

type TaskSource = { readonly projected: boolean; readonly index: ProgressIndex | undefined }

const taskMode = (
  indexes: ReadonlyArray<TaskIndex>,
  projection: ProjectionState,
): TaskSource | 'Empty' => {
  if (indexes.length === 0 && projection === 'Missing') {
    return 'Empty'
  }

  return {
    projected: projection === 'Ready' || projection === 'Replaced',
    index: indexes.find(({ covering }) => covering)?.name,
  }
}

export const workerTaskMode = (db: Database) =>
  taskMode(
    db.query<TaskIndex, []>(taskIndexSql).all(),
    projectionState(db.query<Definition, []>(projectionSql).all()),
  )

const TaskProgress = Schema.Struct({ threadId: ThreadId, sequence: ThreadSequence })

const decodeRows = Schema.decodeUnknownExit(Schema.Array(TaskProgress))

export const decodeTaskProgress = Function.memoize((rows: ReadonlyArray<unknown>) =>
  decodeRows(rows),
)

const readTasks = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threads: ReadonlyArray<ThreadId> | null,
  { projected, index }: TaskSource,
) {
  const rows =
    threads === null
      ? yield* sql.unsafe(openTaskRunsSql(projected, index))
      : yield* sql.unsafe(threadTaskProgressSql(index), [JSON.stringify(threads)])

  return yield* decodeRows(rows)
})

const readMode = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  return taskMode(yield* sql.unsafe<TaskIndex>(taskIndexSql), yield* taskProjectionState(sql))
})

export const taskProgress = (
  sql: SqlClient.SqlClient,
  threads: ReadonlyArray<ThreadId> | null,
  upgraded: boolean,
) =>
  upgraded
    ? readTasks(sql, threads, { projected: true, index: workerProgressIndex })
    : sql.withTransaction(
        Effect.gen(function* () {
          const mode = yield* readMode(sql)

          return mode === 'Empty' ? [] : yield* readTasks(sql, threads, mode)
        }),
      )

export const projectedTasks = (sql: SqlClient.SqlClient, threads: ReadonlyArray<ThreadId> | null) =>
  sql.withTransaction(
    Effect.gen(function* () {
      const mode = yield* readMode(sql)

      if (mode === 'Empty') {
        return []
      }

      return mode.projected && mode.index ? yield* readTasks(sql, threads, mode) : null
    }),
  )
