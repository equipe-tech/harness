import { Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

const tables = [
  'thread_search_state',
  'thread_search_records',
  'thread_search_terms',
  'thread_search_words',
]

const triggers = [
  'forget_search_record',
  'forget_search_index',
  'forget_deleted_search',
  'forget_edited_search',
]

export const searchStorageReady = (sql: SqlClient.SqlClient) =>
  sql`SELECT name FROM sqlite_schema WHERE (type='table' AND name IN ${sql.in(tables)} AND EXISTS(SELECT 1 FROM pragma_table_info('thread_search_records') WHERE name='words'))
    OR (type='trigger' AND name IN ${sql.in(triggers)})`.pipe(
    Effect.map((objects) => objects.length === tables.length + triggers.length),
  )

export const installSearchStorage = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  const [positions] =
    yield* sql`SELECT 1 FROM pragma_table_info('thread_search_records') WHERE name='words'`

  if (!positions) {
    for (const table of tables.toReversed()) {
      yield* sql`DROP TABLE IF EXISTS ${sql(table)}`
    }
  }

  yield* sql`CREATE TABLE IF NOT EXISTS thread_search_state (
    thread_id TEXT PRIMARY KEY, format INTEGER NOT NULL, revision INTEGER NOT NULL,
    schema_version INTEGER NOT NULL, through INTEGER NOT NULL, records INTEGER NOT NULL,
    token TEXT NOT NULL, previews INTEGER NOT NULL DEFAULT 0
  ) WITHOUT ROWID`

  yield* sql`CREATE TABLE IF NOT EXISTS thread_search_records (
    id INTEGER PRIMARY KEY, thread_id TEXT NOT NULL, sequence INTEGER NOT NULL,
    source TEXT NOT NULL, recorded_at INTEGER, run_id TEXT, tool TEXT, files TEXT,
    reference INTEGER, checksum TEXT NOT NULL, signals INTEGER NOT NULL,
    words INTEGER NOT NULL DEFAULT 0, characters INTEGER NOT NULL DEFAULT 0, UNIQUE(thread_id,sequence)
  )`

  yield* sql`CREATE VIRTUAL TABLE IF NOT EXISTS thread_search_terms
    USING fts5(scope, body, content='', contentless_delete=1, tokenize='unicode61 remove_diacritics 2')`

  yield* sql`CREATE VIRTUAL TABLE IF NOT EXISTS thread_search_words
    USING fts5vocab(thread_search_terms, 'instance')`

  yield* sql`INSERT INTO thread_search_terms(thread_search_terms,rank) VALUES('secure-delete',1)`

  yield* sql`CREATE TRIGGER IF NOT EXISTS forget_search_record AFTER DELETE ON thread_search_records
    BEGIN
      DELETE FROM thread_search_terms WHERE rowid=OLD.id;
    END`

  yield* sql`CREATE TRIGGER IF NOT EXISTS forget_search_index AFTER DELETE ON thread_search_state
    BEGIN
      DELETE FROM thread_search_records WHERE thread_id=OLD.thread_id;
    END`

  yield* sql`CREATE TRIGGER IF NOT EXISTS forget_deleted_search AFTER DELETE ON thread_events
    BEGIN
      DELETE FROM thread_search_state WHERE thread_id=OLD.thread_id;
      DELETE FROM thread_search_records WHERE thread_id=OLD.thread_id;
    END`

  yield* sql`CREATE TRIGGER IF NOT EXISTS forget_edited_search AFTER UPDATE ON thread_events
    BEGIN
      DELETE FROM thread_search_state WHERE thread_id IN (OLD.thread_id,NEW.thread_id);
      DELETE FROM thread_search_records WHERE thread_id IN (OLD.thread_id,NEW.thread_id);
    END`
})
