import { Effect, Predicate } from 'effect'
import type { SqlClient } from 'effect/sql'
import { isSqlError } from 'effect/sql/SqlError'

const table = 'thread_history_revisions'

export const missingHistoryRevisions = (error: unknown) => {
  if (!isSqlError(error) || error.reason._tag !== 'UnknownError') {
    return false
  }

  const { cause } = error.reason

  return (
    Predicate.hasProperty(cause, 'message') &&
    (cause.message === `no such table: ${table}` ||
      cause.message === 'no such column: output_zstd' ||
      cause.message === 'no such column: checkpoint' ||
      cause.message === 'no such column: checksum')
  )
}

const bump = (thread: string) => `INSERT INTO ${table} (thread_id, revision) VALUES (${thread}, 1)
      ON CONFLICT (thread_id) DO UPDATE SET revision = revision + 1, checkpoint = NULL, checksum = NULL;`

const triggers = [
  {
    name: 'history_revision_insert',
    sql: `CREATE TRIGGER history_revision_insert BEFORE INSERT ON thread_events
    WHEN NEW.sequence <= (SELECT MAX(sequence) FROM thread_events WHERE thread_id = NEW.thread_id)
    BEGIN ${bump('NEW.thread_id')} END`,
  },
  {
    name: 'history_revision_update',
    sql: `CREATE TRIGGER history_revision_update AFTER UPDATE ON thread_events
    BEGIN ${bump('OLD.thread_id')} ${bump('NEW.thread_id')} END`,
  },
  {
    name: 'history_revision_delete',
    sql: `CREATE TRIGGER history_revision_delete AFTER DELETE ON thread_events
    BEGIN ${bump('OLD.thread_id')} END`,
  },
]

type Definition = { readonly name: string; readonly sql: string; readonly schema: number }

export const historyRevisionCoverage = (sql: SqlClient.SqlClient) =>
  Effect.map(
    sql.unsafe<Definition>(`
      SELECT name, sql, (SELECT schema_version FROM pragma_schema_version) AS schema
      FROM sqlite_schema
      WHERE (type = 'table' AND name = '${table}' AND
        (SELECT COUNT(*) FROM pragma_table_info('${table}')
          WHERE name IN ('checkpoint', 'checksum')) = 2)
        OR (type = 'trigger' AND name GLOB 'history_revision_*')
    `),
    (definitions) => {
      const existing = new Map(definitions.map(({ name, sql: text }) => [name, text]))
      const missing = triggers.filter((entry) => existing.get(entry.name) !== entry.sql)

      return {
        ready: existing.has(table) && missing.length === 0,
        schema: definitions[0]?.schema,
        missing,
      }
    },
  )

export const installHistoryRevisions = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  const { missing } = yield* historyRevisionCoverage(sql)

  yield* sql`CREATE TABLE IF NOT EXISTS thread_history_revisions (
    thread_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, checkpoint TEXT, checksum TEXT
  ) WITHOUT ROWID`

  const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(thread_history_revisions)`

  for (const name of ['checkpoint', 'checksum']) {
    if (!columns.some((column) => column.name === name)) {
      yield* sql`ALTER TABLE thread_history_revisions ADD COLUMN ${sql(name)} TEXT`
    }
  }

  for (const entry of missing) {
    yield* sql`DROP TRIGGER IF EXISTS ${sql(entry.name)}`

    yield* sql.unsafe(entry.sql)
  }
})
