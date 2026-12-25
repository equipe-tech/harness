import type { Database } from 'bun:sqlite'

import type { WorkspaceCheckpoint } from '@harness/contracts/workspace-sync'
import { Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

import { journalDefinitions, journalSchemaSql } from './workspace-change-journal.ts'
import type { SchemaDefinition } from './workspace-change-journal.ts'

const sources = ['thread_open_task_runs', 'thread_events']
const actions = ['insert', 'update', 'delete']
const table = 'thread_projection_revisions'

const retiredTriggers = ['threads', 'thread_starts', 'projects', 'thread_workspace_state'].flatMap(
  (source) => actions.map((action) => `projection_${source}_${action}`),
)

const schemaSql = `
  SELECT name, sql FROM sqlite_schema
  WHERE (type = 'table' AND name IN (${[...sources, table].map((name) => `'${name}'`).join(', ')}))
     OR (type = 'trigger' AND name GLOB 'projection_*')
`

const openRun = (row: string) =>
  `EXISTS (SELECT 1 FROM thread_open_task_runs WHERE thread_id = ${row}.thread_id)`

const triggers = sources.flatMap((source) =>
  actions.map((action) => {
    const name = `projection_${source}_${action}`
    const rows = action === 'update' ? ['OLD', 'NEW'] : [action === 'insert' ? 'NEW' : 'OLD']
    const condition = source === 'thread_events' ? ` WHEN ${rows.map(openRun).join(' OR ')}` : ''

    return {
      source,
      name,
      sql: `CREATE TRIGGER ${name} AFTER ${action} ON ${source}${condition}
            BEGIN UPDATE ${table} SET tasks = tasks + 1; END`,
    }
  }),
)

const inspectTasks = (definitions: ReadonlyArray<SchemaDefinition>) => {
  const existing = new Map(definitions.map(({ name, sql }) => [name, sql]))

  const missing = triggers.filter(
    (entry) => existing.has(entry.source) && existing.get(entry.name) !== entry.sql,
  )

  return {
    covered: existing.has(table) && missing.length === 0,
    missing,
    retired: retiredTriggers.filter((name) => existing.has(name)),
  }
}

const inspect = (sql: SqlClient.SqlClient) =>
  Effect.map(sql.unsafe<SchemaDefinition>(schemaSql), inspectTasks)

export const projectionRevisionsReady = (sql: SqlClient.SqlClient) =>
  Effect.map(inspect(sql), ({ covered }) => covered)

export const installProjectionRevisions = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  const { missing, retired } = yield* inspect(sql)

  yield* sql`CREATE TABLE IF NOT EXISTS thread_projection_revisions (
    id INTEGER PRIMARY KEY CHECK (id = 1), workspace INTEGER NOT NULL, tasks INTEGER NOT NULL
  )`

  yield* sql`INSERT OR IGNORE INTO thread_projection_revisions VALUES (1, 0, 0)`

  for (const name of retired) {
    yield* sql`DROP TRIGGER ${sql(name)}`
  }

  for (const entry of missing) {
    yield* sql`DROP TRIGGER IF EXISTS ${sql(entry.name)}`

    yield* sql.unsafe(entry.sql)
  }
})

type Projection = 'workspace' | 'tasks'

type Coverage = Readonly<Record<Projection, boolean>>

const readCoverage = (db: Database): Coverage => ({
  workspace: journalDefinitions(db.query<SchemaDefinition, []>(journalSchemaSql).all()).covered,
  tasks: inspectTasks(db.query<SchemaDefinition, []>(schemaSql).all()).covered,
})

type Stamp = { readonly data: number; readonly schema: number }

type ProjectionVersion = Stamp & {
  readonly covered: Coverage
  readonly tasks: number | undefined
  readonly cursor: WorkspaceCheckpoint | undefined
}

const projectionStamp = (projection: Projection, version: ProjectionVersion) => {
  const { schema, data, tasks, cursor } = version

  if (projection === 'workspace' && cursor) {
    const stamp = `${schema}:journal:${cursor.epoch}:${cursor.sequence}`

    return {
      stamp,
      activeStamp: `${stamp}:data:${data}`,
      journal: { schema, revision: stamp },
    }
  }

  const stamp =
    projection === 'tasks' && tasks !== undefined && Number.isSafeInteger(tasks) && tasks >= 0
      ? `${schema}:revision:${tasks}`
      : `${schema}:data:${data}`

  return { stamp, activeStamp: stamp }
}

export const makeProjectionVersion = (
  db: Database,
  checkpoint: (db: Database) => WorkspaceCheckpoint | undefined,
) => {
  const stamp = db.query<Stamp, []>(
    'SELECT data_version AS data, schema_version AS schema FROM pragma_data_version, pragma_schema_version',
  )

  const refresh = db.transaction(
    (priorSchema: number | undefined, ready: Coverage | undefined): ProjectionVersion => {
      const current = stamp.get()

      if (!current) {
        throw new Error('Missing SQLite version')
      }

      const covered = ready && priorSchema === current.schema ? ready : readCoverage(db)

      const revision = covered.tasks
        ? db
            .query<{ readonly tasks: number }, []>(
              'SELECT tasks FROM thread_projection_revisions WHERE id = 1',
            )
            .get()
        : null

      return {
        ...current,
        covered,
        tasks: revision?.tasks,
        cursor: covered.workspace ? checkpoint(db) : undefined,
      }
    },
  )

  let previous: ReturnType<typeof refresh> | undefined

  const read = () => {
    const current = stamp.get()

    if (!previous || current?.data !== previous.data || current.schema !== previous.schema) {
      previous = refresh(previous?.schema, previous?.covered)
    }

    return previous
  }

  return {
    current: (projection: Projection) => projectionStamp(projection, read()),
    both: () => {
      const snapshot = read()

      return {
        workspace: projectionStamp('workspace', snapshot).stamp,
        tasks: projectionStamp('tasks', snapshot).stamp,
      }
    },
  }
}
