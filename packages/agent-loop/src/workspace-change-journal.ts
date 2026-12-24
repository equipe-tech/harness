import { WorkspaceCheckpoint } from '@harness/contracts/workspace-sync'
import { Effect, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'
import type { SqlError } from 'effect/sql/SqlError'

import { workspaceStateStatus } from './thread-workspace-state.ts'

const retention = 4096
const trimInterval = 256
const randomEpoch = 'lower(hex(randomblob(16)))'

const Change = Schema.Struct({
  kind: Schema.Literals(['Thread', 'Project']),
  id: Schema.NonEmptyString,
})

export const latestWorkspaceChange = '(SELECT COALESCE(MAX(sequence), 0) FROM workspace_changes)'

type Batch = {
  readonly cursor: WorkspaceCheckpoint
  readonly changes: ReadonlyArray<typeof Change.Type> | null
}

const isCursor = Schema.is(WorkspaceCheckpoint)
const isChangeGroup = Schema.is(Schema.Struct({ ...Change.fields, occurrences: Schema.Natural }))

const tables = [
  {
    name: 'workspace_change_cursor',
    sql: `CREATE TABLE workspace_change_cursor (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      sources TEXT NOT NULL, epoch TEXT NOT NULL,
      schema_cookie INTEGER NOT NULL
    ) STRICT`,
  },
  {
    name: 'workspace_changes',
    sql: `CREATE TABLE workspace_changes (
      sequence INTEGER PRIMARY KEY, kind TEXT NOT NULL, id TEXT NOT NULL
    ) STRICT`,
  },
]

const sources = [
  { table: 'threads', key: 'id', kind: 'Thread' },
  { table: 'thread_starts', key: 'id', kind: 'Thread' },
  { table: 'thread_workspace_state', key: 'thread_id', kind: 'Thread' },
  { table: 'projects', key: 'path', kind: 'Project' },
]

const maintenance = [
  {
    name: 'workspace_change_trim',
    sql: `CREATE TRIGGER workspace_change_trim AFTER INSERT ON workspace_changes
      WHEN NEW.sequence > ${retention} AND NEW.sequence % ${trimInterval} = 0
      BEGIN
        DELETE FROM workspace_changes WHERE sequence <= NEW.sequence - ${retention};
      END`,
  },
  {
    name: 'workspace_change_rotate',
    sql: `CREATE TRIGGER workspace_change_rotate AFTER DELETE ON workspace_changes
      WHEN OLD.sequence > ${latestWorkspaceChange}
      BEGIN
        UPDATE workspace_change_cursor SET epoch = ${randomEpoch};
      END`,
  },
  {
    name: 'workspace_change_move',
    sql: `CREATE TRIGGER workspace_change_move AFTER UPDATE ON workspace_changes
      WHEN OLD.sequence IS NOT NEW.sequence
      BEGIN
        UPDATE workspace_change_cursor SET epoch = ${randomEpoch};
      END`,
  },
  {
    name: 'workspace_change_limit',
    sql: `CREATE TRIGGER workspace_change_limit AFTER INSERT ON workspace_changes
      WHEN NEW.sequence >= ${Number.MAX_SAFE_INTEGER}
      BEGIN
        DELETE FROM workspace_changes;
      END`,
  },
]

const journalKey = (key: string) => `CASE WHEN typeof(${key}) = 'text' THEN ${key} ELSE '' END`

const sourceTriggers = [
  { action: 'insert', event: () => 'INSERT', rows: ['NEW'] },
  { action: 'update', event: () => 'UPDATE', rows: ['NEW'], moved: 'IS' },
  {
    action: 'move',
    event: (key: string) => `UPDATE OF ${key}`,
    rows: ['OLD', 'NEW'],
    moved: 'IS NOT',
  },
  { action: 'delete', event: () => 'DELETE', rows: ['OLD'] },
]

const triggers = sources.flatMap(({ table, key, kind }) =>
  sourceTriggers.map(({ action, event, rows, moved }) => {
    const name = `workspace_change_${table}_${action}`
    const condition = moved ? ` WHEN OLD.${key} ${moved} NEW.${key}` : ''

    const changes = rows
      .map(
        (row) =>
          `INSERT INTO workspace_changes (kind, id) VALUES ('${kind}', ${journalKey(`${row}.${key}`)});`,
      )
      .join(' ')

    return {
      table,
      name,
      sql: `CREATE TRIGGER ${name} AFTER ${event(key)} ON ${table}${condition}
        BEGIN ${changes} END`,
    }
  }),
)

export type JournalCoverage = { readonly signature: string; readonly version: number }

const schemaVersion = (sql: SqlClient.SqlClient) =>
  sql<{ readonly schema_version: number }>`PRAGMA schema_version`.pipe(
    Effect.map(([row]) => row?.schema_version),
  )

const coverage = (sql: SqlClient.SqlClient, signature: string) =>
  Effect.map(schemaVersion(sql), (version) =>
    version === undefined ? null : { signature, version },
  )

const readCursor = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  signature: string,
  version?: number,
) {
  const [cursor] = yield* sql`
    SELECT epoch, ${sql.literal(latestWorkspaceChange)} AS sequence FROM workspace_change_cursor
    WHERE singleton = 1 AND sources = ${signature}
      AND schema_cookie = (SELECT schema_version FROM pragma_schema_version)
      AND schema_cookie = COALESCE(${version ?? null}, schema_cookie)
  `

  return isCursor(cursor) ? cursor : null
})

const tableNames = [...sources.map(({ table }) => table), ...tables.map(({ name }) => name)]

export type SchemaDefinition = { readonly name: string; readonly sql: string }

export const journalSchemaSql = `
  SELECT name, sql FROM sqlite_schema
  WHERE (type = 'table' AND name IN (${tableNames.map((name) => `'${name}'`).join(', ')}))
     OR (type = 'trigger' AND name GLOB 'workspace_change_*')
`

export const journalDefinitions = (rows: ReadonlyArray<SchemaDefinition>) => {
  const definitions = new Map(rows.map(({ name, sql }) => [name, sql]))
  const present = sources.filter(({ table }) => definitions.has(table))
  const required = [...maintenance, ...triggers.filter(({ table }) => definitions.has(table))]

  return {
    definitions,
    signature: present.map(({ table }) => table).join(','),
    required,
    covered: [...tables, ...required].every(({ name, sql }) => definitions.get(name) === sql),
  }
}

const inspect = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  const schema = journalDefinitions(yield* sql.unsafe<SchemaDefinition>(journalSchemaSql))
  const cursor = schema.covered ? yield* readCursor(sql, schema.signature) : null

  return { ...schema, cursor }
})

export const workspaceJournalCoverage = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  const { cursor, signature } = yield* inspect(sql)

  return cursor === null ? undefined : yield* coverage(sql, signature)
})

export const matchesJournalCoverage = (sql: SqlClient.SqlClient, known: JournalCoverage) =>
  readCursor(sql, known.signature, known.version).pipe(
    Effect.map((cursor) => cursor !== null),
    Effect.catchIf(
      (error) => error.reason._tag === 'UnknownError',
      (error) =>
        Effect.flatMap(schemaVersion(sql), (version) =>
          version === known.version ? Effect.fail(error) : Effect.succeed(false),
        ),
    ),
  )

export const installWorkspaceJournal = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  const { cursor, signature, required, definitions } = yield* inspect(sql)

  if (cursor !== null) {
    return yield* coverage(sql, signature)
  }

  for (const trigger of [...maintenance, ...triggers]) {
    if (definitions.has(trigger.name)) {
      yield* sql`DROP TRIGGER ${sql(trigger.name)}`
    }
  }

  for (const table of tables) {
    yield* sql`DROP TABLE IF EXISTS ${sql(table.name)}`

    yield* sql.unsafe(table.sql)
  }

  for (const trigger of required) {
    yield* sql.unsafe(trigger.sql)
  }

  yield* sql`
    INSERT INTO workspace_change_cursor
    SELECT 1, ${signature}, ${sql.literal(randomEpoch)}, schema_version FROM pragma_schema_version
  `

  return yield* coverage(sql, signature)
})

const readChanges = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  cursor: WorkspaceCheckpoint,
  after?: WorkspaceCheckpoint,
): Effect.fn.Return<Batch['changes'], SqlError> {
  if (!isCursor(after) || after.epoch !== cursor.epoch) {
    return null
  }

  const distance = cursor.sequence - after.sequence

  if (distance < 0 || distance > retention) {
    return null
  }

  if (distance === 0) {
    return []
  }

  const rows = yield* sql`
    SELECT kind, id, count(*) AS occurrences FROM workspace_changes
    WHERE sequence > ${after.sequence} AND sequence <= ${cursor.sequence}
    GROUP BY kind, id ORDER BY min(sequence)
  `

  const changes: Array<typeof Change.Type> = []
  let count = 0

  for (const row of rows) {
    if (!isChangeGroup(row)) {
      return null
    }

    count += row.occurrences

    changes.push({ kind: row.kind, id: row.id })
  }

  return count === distance ? changes : null
})

export const workspaceChanges =
  (sql: SqlClient.SqlClient) =>
  (after?: WorkspaceCheckpoint): Effect.Effect<Batch | null, SqlError> =>
    sql.withTransaction(
      Effect.gen(function* () {
        const { cursor } = yield* inspect(sql)

        if (cursor === null || (yield* workspaceStateStatus(sql)) !== 'Ready') {
          return null
        }

        return { cursor, changes: yield* readChanges(sql, cursor, after) }
      }),
    )
