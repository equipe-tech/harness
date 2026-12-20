import { WorkspaceCheckpoint } from '@harness/contracts/workspace-sync'
import { Effect, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'
import type { SqlError } from 'effect/sql/SqlError'

import { workspaceStateStatus } from './thread-workspace-state.ts'

const retention = 4096
const randomEpoch = 'lower(hex(randomblob(16)))'

const Change = Schema.Struct({
  kind: Schema.Literals(['Thread', 'Project']),
  id: Schema.NonEmptyString,
})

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
      sources TEXT NOT NULL, epoch TEXT NOT NULL, sequence INTEGER NOT NULL,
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

const trim = {
  name: 'workspace_change_trim',
  sql: `CREATE TRIGGER workspace_change_trim AFTER UPDATE OF sequence ON workspace_change_cursor
    WHEN NEW.sequence > ${retention}
    BEGIN
      DELETE FROM workspace_changes WHERE sequence <= NEW.sequence - ${retention};
    END`,
}

const rotate = {
  name: 'workspace_change_rotate',
  sql: `CREATE TRIGGER workspace_change_rotate AFTER UPDATE OF sequence ON workspace_change_cursor
    WHEN NEW.sequence >= ${Number.MAX_SAFE_INTEGER - 1} AND NEW.sequence - OLD.sequence BETWEEN 1 AND 2
    BEGIN
      DELETE FROM workspace_changes;
      UPDATE workspace_change_cursor SET epoch = ${randomEpoch}, sequence = NEW.sequence - OLD.sequence;
    END`,
}

const journalKey = (key: string) => `CASE WHEN typeof(${key}) = 'text' THEN ${key} ELSE '' END`

const triggers = sources.flatMap(({ table, key, kind }) =>
  ['insert', 'update', 'delete'].map((action) => {
    const name = `workspace_change_${table}_${action}`
    const row = action === 'delete' ? 'OLD' : 'NEW'
    const moved = `OLD.${key} IS NOT NEW.${key}`
    const increment = action === 'update' ? `1 + (${moved})` : '1'

    const previous =
      action === 'update'
        ? `INSERT INTO workspace_changes SELECT sequence - 1, '${kind}', ${journalKey(`OLD.${key}`)}
           FROM workspace_change_cursor WHERE ${moved};`
        : ''

    return {
      table,
      name,
      sql: `CREATE TRIGGER ${name} AFTER ${action} ON ${table}
        BEGIN
          UPDATE workspace_change_cursor SET sequence = sequence + ${increment};
          ${previous}
          INSERT INTO workspace_changes SELECT sequence, '${kind}', ${journalKey(`${row}.${key}`)} FROM workspace_change_cursor;
        END`,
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
    SELECT epoch, sequence FROM workspace_change_cursor
    WHERE singleton = 1 AND sources = ${signature}
      AND schema_cookie = (SELECT schema_version FROM pragma_schema_version)
      AND schema_cookie = COALESCE(${version ?? null}, schema_cookie)
      AND NOT EXISTS (SELECT 1 FROM workspace_changes WHERE sequence > workspace_change_cursor.sequence)
  `

  return isCursor(cursor) ? cursor : null
})

const tableNames = [...sources.map(({ table }) => table), ...tables.map(({ name }) => name)]

const inspect = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  const rows = yield* sql<{ readonly name: string; readonly sql: string }>`
    SELECT name, sql FROM sqlite_schema
    WHERE (type = 'table' AND name IN ${sql.in(tableNames)})
       OR (type = 'trigger' AND name GLOB 'workspace_change_*')
  `

  const definitions = new Map(rows.map(({ name, sql: definition }) => [name, definition]))
  const present = sources.filter(({ table }) => definitions.has(table))
  const signature = present.map(({ table }) => table).join(',')
  const required = [trim, rotate, ...triggers.filter(({ table }) => definitions.has(table))]

  const covered = [...tables, ...required].every(
    ({ name, sql: definition }) => definitions.get(name) === definition,
  )

  const cursor = covered ? yield* readCursor(sql, signature) : null

  return { signature, required, cursor, definitions }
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

  for (const trigger of [trim, rotate, ...triggers]) {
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
    SELECT 1, ${signature}, ${sql.literal(randomEpoch)}, 0, schema_version FROM pragma_schema_version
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
