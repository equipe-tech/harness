import { Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

export const migrateMemory = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  yield* sql`CREATE TABLE IF NOT EXISTS memory_settings (
    scope TEXT PRIMARY KEY,
    version TEXT NOT NULL,
    enabled INTEGER NOT NULL,
    history TEXT NOT NULL,
    workers INTEGER NOT NULL
  ) WITHOUT ROWID`

  yield* sql`CREATE TABLE IF NOT EXISTS memory_entries (
    scope TEXT NOT NULL, id TEXT NOT NULL, kind TEXT NOT NULL, topic TEXT NOT NULL,
    identity TEXT NOT NULL, content TEXT NOT NULL, updated_at INTEGER NOT NULL,
    thread_id TEXT, sequence INTEGER, revision INTEGER,
    PRIMARY KEY(scope,id), UNIQUE(scope,identity)
  ) WITHOUT ROWID`

  yield* sql`CREATE INDEX IF NOT EXISTS memory_sources ON memory_entries(thread_id)
    WHERE thread_id IS NOT NULL`

  yield* sql`CREATE TRIGGER IF NOT EXISTS forget_thread_memory AFTER DELETE ON threads
    BEGIN
      UPDATE memory_settings SET version=lower(hex(randomblob(16)))
        WHERE scope IN (SELECT scope FROM memory_entries WHERE thread_id=OLD.id);
      DELETE FROM memory_entries WHERE thread_id=OLD.id;
    END`
})
