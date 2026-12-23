import { StorageEvent, StoragePolicy } from '@harness/contracts/workspace-repair'
import { Effect, Option, Schema } from 'effect'
import { SqlSchema } from 'effect/sql'
import type { SqlClient } from 'effect/sql'

import { WorktreeRevision } from './thread-archives.ts'
import { onFindError, onUpdateError } from './thread-catalog-error.ts'
import { reconnectCheckout } from './thread-reconnect.ts'

const CatalogWorktree = Schema.Struct({
  ...WorktreeRevision.fields,
  head: Schema.NullOr(WorktreeRevision.fields.head),
  archivedAt: Schema.NullOr(Schema.Natural),
})

const SavedPolicy = Schema.fromJsonString(StoragePolicy)

const defaultPolicy: StoragePolicy = { hours: 0, snapshotChanges: false }

export const migrateThreadStorage = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  yield* sql`
    CREATE TABLE IF NOT EXISTS project_directories (
      path TEXT PRIMARY KEY NOT NULL,
      identity TEXT NOT NULL
    ) WITHOUT ROWID
  `

  yield* sql`
    CREATE TABLE IF NOT EXISTS worktree_placements (
      path TEXT PRIMARY KEY NOT NULL,
      project TEXT NOT NULL,
      original_project TEXT NOT NULL
    ) WITHOUT ROWID
  `

  yield* sql`
    CREATE TRIGGER IF NOT EXISTS forget_unused_placement AFTER DELETE ON threads
    BEGIN
      DELETE FROM worktree_placements WHERE path = OLD.cwd
        AND NOT EXISTS (SELECT 1 FROM threads WHERE cwd = OLD.cwd)
        AND NOT EXISTS (SELECT 1 FROM discarded_worktrees WHERE path = OLD.cwd);
    END
  `

  yield* sql`
    CREATE TRIGGER IF NOT EXISTS forget_discarded_placement AFTER DELETE ON discarded_worktrees
    BEGIN
      DELETE FROM worktree_placements WHERE path = OLD.path
        AND NOT EXISTS (SELECT 1 FROM threads WHERE cwd = OLD.path);
    END
  `

  const unusedDirectory = sql`NOT EXISTS (
    SELECT 1 FROM threads WHERE project = project_directories.path
      OR (project IS NULL AND cwd = project_directories.path)
  )`

  yield* sql`DELETE FROM project_directories WHERE ${unusedDirectory}`

  yield* sql`
    CREATE TRIGGER IF NOT EXISTS forget_project_directory AFTER DELETE ON threads
    BEGIN
      DELETE FROM project_directories
      WHERE path = COALESCE(OLD.project, OLD.cwd) AND ${unusedDirectory};
    END
  `

  yield* sql`
    CREATE TABLE IF NOT EXISTS storage_events (
      sequence INTEGER PRIMARY KEY,
      at INTEGER NOT NULL,
      path TEXT NOT NULL,
      action TEXT NOT NULL,
      detail TEXT NOT NULL
    )
  `

  yield* sql`
    CREATE TRIGGER IF NOT EXISTS trim_storage_events AFTER INSERT ON storage_events
    BEGIN
      DELETE FROM storage_events WHERE sequence <= NEW.sequence - 200;
    END
  `

  yield* sql`
    CREATE TABLE IF NOT EXISTS worktree_revisions (
      path TEXT PRIMARY KEY NOT NULL,
      project TEXT NOT NULL,
      branch TEXT,
      head TEXT NOT NULL
    ) WITHOUT ROWID
  `

  yield* sql`
    CREATE TRIGGER IF NOT EXISTS reset_worktree_revision BEFORE INSERT ON threads
    WHEN NEW.coordinator IS NULL
    BEGIN
      DELETE FROM worktree_revisions WHERE path = NEW.cwd AND (
        project IS NOT COALESCE(NEW.project, NEW.cwd) OR NOT EXISTS (
          SELECT 1 FROM threads WHERE project IS NEW.project AND cwd = NEW.cwd
        )
      );
    END
  `

  yield* sql`
    CREATE TRIGGER IF NOT EXISTS reset_branch_revision BEFORE INSERT ON automatic_branches
    BEGIN
      DELETE FROM worktree_revisions WHERE path = NEW.path;
    END
  `

  yield* sql`
    CREATE TRIGGER IF NOT EXISTS rename_branch_revision AFTER UPDATE OF branch ON automatic_branches
    BEGIN
      UPDATE worktree_revisions SET branch = NEW.branch
      WHERE path = OLD.path AND project = OLD.project AND branch = OLD.branch;
    END
  `

  yield* sql`
    CREATE TRIGGER IF NOT EXISTS forget_worktree_revision AFTER DELETE ON threads
    BEGIN
      DELETE FROM worktree_revisions
      WHERE path = OLD.cwd AND project = COALESCE(OLD.project, OLD.cwd)
        AND NOT EXISTS (SELECT 1 FROM threads WHERE project IS OLD.project AND cwd = OLD.cwd);
    END
  `
})

export const storedThreadStorage = (sql: SqlClient.SqlClient) => {
  const directory = SqlSchema.findOneOption({
    Request: Schema.NonEmptyString,
    Result: Schema.Struct({ identity: Schema.NonEmptyString }),
    execute: (path) => sql`SELECT identity FROM project_directories WHERE path = ${path}`,
  })

  const policy = SqlSchema.findOneOption({
    Request: Schema.Void,
    Result: Schema.Struct({ value: SavedPolicy }),
    execute: () => sql`SELECT value FROM workspace_settings WHERE name = 'storage_policy'`,
  })

  const configure = SqlSchema.void({
    Request: SavedPolicy,
    execute: (value) => sql`
      INSERT INTO workspace_settings (name, value) VALUES ('storage_policy', ${value})
      ON CONFLICT (name) DO UPDATE SET value = excluded.value
    `,
  })

  const events =
    sql`SELECT at, path, action, detail FROM storage_events ORDER BY sequence DESC`.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(StorageEvent))),
      Effect.mapError(onFindError),
    )

  const log = SqlSchema.void({
    Request: StorageEvent,
    execute: ({ at, path, action, detail }) => sql`
      INSERT INTO storage_events (at, path, action, detail) VALUES (${at}, ${path}, ${action}, ${detail})
    `,
  })

  const entries = sql`
    WITH worktrees AS (
      SELECT cwd AS path, project,
        CASE WHEN COUNT(archived_at) = COUNT(*) THEN MAX(archived_at) END AS archivedAt
      FROM threads WHERE project IS NOT NULL AND cwd <> project
      GROUP BY project, cwd
    )
    SELECT w.path, w.project, w.archivedAt,
      CASE WHEN r.path IS NOT NULL THEN r.branch
        WHEN c.path IS NOT NULL THEN c.branch ELSE a.branch END AS branch,
      COALESCE(r.head, c.head, a.head) AS head
    FROM worktrees w
    LEFT JOIN worktree_revisions r USING (path, project)
    LEFT JOIN reclaimed_worktrees c USING (path, project)
    LEFT JOIN automatic_branches a USING (path, project)
    ORDER BY w.project, w.path
  `.pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(CatalogWorktree))),
    Effect.mapError(onFindError),
  )

  const latest = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: WorktreeRevision,
    execute: (path) =>
      sql`SELECT path, project, branch, head FROM worktree_revisions WHERE path = ${path}`,
  })

  const remember = SqlSchema.void({
    Request: WorktreeRevision,
    execute: ({ path, project, branch, head }) => sql`
      INSERT INTO worktree_revisions (path, project, branch, head)
      VALUES (${path}, ${project}, ${branch}, ${head})
      ON CONFLICT (path) DO UPDATE SET project = excluded.project,
        branch = excluded.branch, head = excluded.head
      WHERE project <> excluded.project OR branch IS NOT excluded.branch OR head <> excluded.head
    `,
  })

  return {
    placement: (project: string, path: string) =>
      sql<{ readonly original: string }>`
        SELECT original_project AS original FROM worktree_placements
        WHERE path = ${path} AND project = ${project}
      `.pipe(
        Effect.map((rows) => rows[0]?.original ?? project),
        Effect.mapError(onFindError),
      ),
    directory: (path: string) =>
      directory(path).pipe(
        Effect.map(Option.map((row) => row.identity)),
        Effect.mapError(onFindError),
      ),
    bindDirectory: (path: string, identity: string) =>
      sql`INSERT INTO project_directories (path, identity) VALUES (${path}, ${identity})
        ON CONFLICT (path) DO NOTHING`.pipe(Effect.asVoid, Effect.mapError(onUpdateError)),
    policy: policy(undefined).pipe(
      Effect.map(Option.match({ onNone: () => defaultPolicy, onSome: ({ value }) => value })),
      Effect.mapError(onFindError),
    ),
    configure: (value: StoragePolicy) => configure(value).pipe(Effect.mapError(onUpdateError)),
    events,
    log: (event: StorageEvent) => log(event).pipe(Effect.mapError(onUpdateError)),
    entries,
    latest: (path: string) => latest(path).pipe(Effect.mapError(onFindError)),
    remember: (row: typeof WorktreeRevision.Type) =>
      remember(row).pipe(Effect.mapError(onUpdateError)),
    reconnect: reconnectCheckout(sql),
  }
}
