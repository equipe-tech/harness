import type { Database } from 'bun:sqlite'

import type { WorkspaceCheckpoint } from '@harness/contracts/workspace-sync'
import { Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

const workspace = ['threads', 'thread_starts', 'projects', 'thread_workspace_state']
const tasks = ['thread_open_task_runs', 'thread_events']
const sources = [...workspace, ...tasks]
const table = 'thread_projection_revisions'

const schemaSql = `
  SELECT name, sql FROM sqlite_schema
  WHERE (type = 'table' AND name IN (${[...sources, table].map((name) => `'${name}'`).join(', ')}))
     OR (type = 'trigger' AND name GLOB 'projection_*')
`

type Definition = { readonly name: string; readonly sql: string }

const openRun = (row: string) =>
  `EXISTS (SELECT 1 FROM thread_open_task_runs WHERE thread_id = ${row}.thread_id)`

const triggers = sources.flatMap((source) =>
  ['insert', 'update', 'delete'].map((action) => {
    const name = `projection_${source}_${action}`
    const column = workspace.includes(source) ? 'workspace' : 'tasks'
    const rows = action === 'update' ? ['OLD', 'NEW'] : [action === 'insert' ? 'NEW' : 'OLD']
    const condition = source === 'thread_events' ? ` WHEN ${rows.map(openRun).join(' OR ')}` : ''

    return {
      source,
      column,
      name,
      sql: `CREATE TRIGGER ${name} AFTER ${action} ON ${source}${condition}
            BEGIN UPDATE ${table} SET ${column} = ${column} + 1; END`,
    }
  }),
)

const coverage = (definitions: ReadonlyArray<Definition>) => {
  const existing = new Map(definitions.map(({ name, sql }) => [name, sql]))

  const missing = triggers.filter(
    (entry) => existing.has(entry.source) && existing.get(entry.name) !== entry.sql,
  )

  const covered = {
    workspace: existing.has(table) && !missing.some(({ column }) => column === 'workspace'),
    tasks: existing.has(table) && !missing.some(({ column }) => column === 'tasks'),
  }

  return { covered, missing }
}

const inspect = (sql: SqlClient.SqlClient) =>
  Effect.map(sql.unsafe<Definition>(schemaSql), coverage)

export const projectionRevisionsReady = (sql: SqlClient.SqlClient) =>
  Effect.map(inspect(sql), ({ covered }) => covered.workspace && covered.tasks)

export const installProjectionRevisions = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  const { missing } = yield* inspect(sql)

  yield* sql`CREATE TABLE IF NOT EXISTS thread_projection_revisions (
    id INTEGER PRIMARY KEY CHECK (id = 1), workspace INTEGER NOT NULL, tasks INTEGER NOT NULL
  )`

  yield* sql`INSERT OR IGNORE INTO thread_projection_revisions VALUES (1, 0, 0)`

  for (const entry of missing) {
    yield* sql`DROP TRIGGER IF EXISTS ${sql(entry.name)}`

    yield* sql.unsafe(entry.sql)
  }
})

type Stamp = { readonly data: number; readonly schema: number }

type Revisions = { readonly workspace: number; readonly tasks: number }

type ProjectionVersion = Stamp & {
  readonly covered: ReturnType<typeof coverage>['covered']
  readonly revisions: Revisions | null
  readonly cursor: WorkspaceCheckpoint | undefined
}

const projectionStamp = (projection: keyof Revisions, version: ProjectionVersion) => {
  const { schema, data, covered, revisions, cursor } = version
  const counter = revisions?.[projection]

  if (
    covered[projection] &&
    counter !== undefined &&
    Number.isSafeInteger(counter) &&
    counter >= 0
  ) {
    const revision = `${schema}:revision:${counter}`

    if (projection === 'tasks') {
      return { stamp: revision }
    }

    if (cursor) {
      const stamp = `${revision}:${cursor.epoch}:${cursor.sequence}`

      return { stamp, revision, activeStamp: `${stamp}:data:${data}` }
    }
  }

  return { stamp: `${schema}:data:${data}` }
}

export const makeProjectionVersion = (
  db: Database,
  checkpoint: (db: Database) => WorkspaceCheckpoint | undefined,
) => {
  const stamp = db.query<Stamp, []>(
    'SELECT data_version AS data, schema_version AS schema FROM pragma_data_version, pragma_schema_version',
  )

  const refresh = db.transaction(
    (
      priorSchema: number | undefined,
      ready: ReturnType<typeof coverage>['covered'] | undefined,
    ) => {
      const current = stamp.get()

      if (!current) {
        throw new Error('Missing SQLite version')
      }

      const covered =
        ready && priorSchema === current.schema
          ? ready
          : coverage(db.query<Definition, []>(schemaSql).all()).covered

      const revisions =
        covered.workspace || covered.tasks
          ? db
              .query<Revisions, []>(
                'SELECT workspace, tasks FROM thread_projection_revisions WHERE id = 1',
              )
              .get()
          : null

      return {
        ...current,
        covered,
        revisions,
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
    current: (projection: keyof Revisions) => projectionStamp(projection, read()),
    both: () => {
      const snapshot = read()

      return {
        workspace: projectionStamp('workspace', snapshot).stamp,
        tasks: projectionStamp('tasks', snapshot).stamp,
      }
    },
  }
}
