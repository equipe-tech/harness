import { WorkspaceCheckpoint } from '@harness/contracts/workspace-sync'
import { Effect, Schema } from 'effect'
import type { SqlClient, Statement } from 'effect/sql'
import type { SqlError } from 'effect/sql/SqlError'

import { workspaceStateReady } from './thread-workspace-state.ts'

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
  { table: 'threads', key: 'id', kind: 'Thread', unique: 'origin_input' },
  { table: 'thread_starts', key: 'id', kind: 'Thread', unique: 'origin_input' },
  { table: 'thread_workspace_state', key: 'thread_id', kind: 'Thread' },
  { table: 'background_waits', key: 'thread_id', kind: 'Thread' },
  { table: 'request_waits', key: 'thread_id', kind: 'Thread' },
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

const triggers = sources.flatMap(({ table, key, kind }) =>
  ['insert', 'update', 'delete'].map((action) => {
    const name = `workspace_change_${table}_${action}`
    const row = action === 'delete' ? 'OLD' : 'NEW'

    const previous =
      action === 'update'
        ? `INSERT INTO workspace_changes (kind, id) SELECT '${kind}', ${journalKey(`OLD.${key}`)}
           WHERE OLD.${key} IS NOT NEW.${key};`
        : ''

    return {
      table,
      name,
      sql: `CREATE TRIGGER ${name} AFTER ${action} ON ${table}
        BEGIN
          ${previous}
          INSERT INTO workspace_changes (kind, id) VALUES ('${kind}', ${journalKey(`${row}.${key}`)});
        END`,
    }
  }),
)

const replacements = sources.flatMap(({ table, key, kind, unique }) =>
  unique === undefined
    ? []
    : [
        { action: 'insert', event: 'INSERT' },
        { action: 'update', event: `UPDATE OF ${unique}` },
      ].map(({ action, event }) => {
        const name = `workspace_change_${table}_replace_${action}`

        return {
          table,
          unique,
          name,
          sql: `CREATE TRIGGER ${name} BEFORE ${event} ON ${table}
            BEGIN
              INSERT INTO workspace_changes (kind, id)
              SELECT '${kind}', ${journalKey(key)} FROM ${table}
              WHERE ${unique} = NEW.${unique} AND ${key} IS NOT NEW.${key};
            END`,
        }
      }),
)

const recipientNames = [
  { table: 'threads', column: 'title', key: 'id' },
  { table: 'thread_workspace_state', column: 'derived_title', key: 'thread_id' },
].flatMap(({ table, column, key }) =>
  [
    {
      action: 'insert',
      event: 'INSERT',
      row: 'NEW',
      when: `WHEN NEW.${column} IS NOT NULL`,
    },
    {
      action: 'update',
      event: `UPDATE OF ${column}`,
      row: 'NEW',
      when: `WHEN OLD.${column} IS NOT NEW.${column}`,
    },
    {
      action: 'delete',
      event: 'DELETE',
      row: 'OLD',
      when: `WHEN OLD.${column} IS NOT NULL`,
    },
  ].map(({ action, event, row, when }) => {
    const name = `workspace_change_recipient_${table}_${action}`

    return {
      table,
      name,
      sql: `CREATE TRIGGER ${name} AFTER ${event} ON ${table} ${when}
        BEGIN
          INSERT INTO workspace_changes (kind, id)
          SELECT 'Thread', thread_id FROM request_waits WHERE target = ${row}.${key};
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
  probe?: Statement.Fragment,
) {
  const [cursor] = yield* sql<{ readonly confirmed?: number }>`
    SELECT epoch, ${sql.literal(latestWorkspaceChange)} AS sequence
      ${probe ? sql`, (${probe}) AS confirmed` : sql``}
    FROM workspace_change_cursor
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

  const required = [
    ...maintenance,
    ...triggers.filter(({ table }) => definitions.has(table)),
    ...replacements.filter(({ table, unique }) => definitions.get(table)?.includes(unique)),
    ...recipientNames.filter(
      ({ table }) => definitions.has(table) && definitions.has('request_waits'),
    ),
  ]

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

export const checkJournalCoverage = (
  sql: SqlClient.SqlClient,
  known: JournalCoverage,
  probe?: Statement.Fragment,
) =>
  readCursor(sql, known.signature, known.version, probe).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === 'UnknownError',
      (error) =>
        Effect.flatMap(schemaVersion(sql), (version) =>
          version === known.version ? Effect.fail(error) : Effect.succeed(null),
        ),
    ),
  )

export const installWorkspaceJournal = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  const { cursor, signature, required, definitions } = yield* inspect(sql)

  if (cursor !== null) {
    return yield* coverage(sql, signature)
  }

  for (const trigger of [...maintenance, ...triggers, ...replacements, ...recipientNames]) {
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

export const changedKeysSql = `
  SELECT kind, id, count(*) AS occurrences FROM workspace_changes
  WHERE sequence > ? AND sequence <= ?
  GROUP BY kind, id ORDER BY min(sequence)
`

export const replayDistance = (cursor: WorkspaceCheckpoint, after?: WorkspaceCheckpoint) => {
  if (!isCursor(after) || after.epoch !== cursor.epoch) {
    return null
  }

  const distance = cursor.sequence - after.sequence

  return distance < 0 || distance > retention ? null : distance
}

export const completeChanges = (
  rows: ReadonlyArray<unknown>,
  distance: number,
): Batch['changes'] => {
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
}

const readChanges = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  cursor: WorkspaceCheckpoint,
  after?: WorkspaceCheckpoint,
): Effect.fn.Return<Batch['changes'], SqlError> {
  const distance = replayDistance(cursor, after)

  if (distance === null) {
    return null
  }

  if (distance === 0) {
    return []
  }

  const rows = yield* sql.unsafe(changedKeysSql, [cursor.sequence - distance, cursor.sequence])

  return completeChanges(rows, distance)
})

export const workspaceChanges =
  (sql: SqlClient.SqlClient) =>
  (after?: WorkspaceCheckpoint): Effect.Effect<Batch | null, SqlError> =>
    sql.withTransaction(
      Effect.gen(function* () {
        const { cursor } = yield* inspect(sql)

        if (cursor === null || !(yield* workspaceStateReady(sql))) {
          return null
        }

        return { cursor, changes: yield* readChanges(sql, cursor, after) }
      }),
    )
