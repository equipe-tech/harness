export const workspaceCatalogTables = `
  CREATE TABLE threads (
    id TEXT PRIMARY KEY, cwd TEXT, project TEXT, model TEXT, thinking TEXT, speed TEXT, system_prompt TEXT,
    title TEXT, read_sequence INTEGER NOT NULL DEFAULT 0, coordinator TEXT, account TEXT, archived_at INTEGER,
    pinned_at INTEGER, thread_group TEXT, lifecycle TEXT, position REAL,
    side_access TEXT, side_finished_at INTEGER
  ) WITHOUT ROWID;
  CREATE TABLE thread_starts (
    id TEXT PRIMARY KEY, request TEXT, started_at INTEGER, failure TEXT, revision INTEGER NOT NULL DEFAULT 0
  ) WITHOUT ROWID;
  CREATE TABLE projects (path TEXT PRIMARY KEY, name TEXT, removed_at INTEGER) WITHOUT ROWID;
`
