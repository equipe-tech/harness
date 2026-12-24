import { installLifecycleEvents } from '@harness/agent-loop/thread-store'
import { Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

import { migrateCoordination } from './coordination-schema.ts'
import { migrateMemory } from './memory-schema.ts'
import { migrateSavedProjects } from './saved-projects.ts'
import { createTaskWorktrees } from './task-worktrees.ts'
import { migrateThreadArchives } from './thread-archives.ts'
import { migrateThreadBranches } from './thread-branches.ts'
import { healGroups } from './thread-groups.ts'
import { migrateThreadOrganization } from './thread-organization.ts'
import { migrateThreadStorage } from './thread-storage.ts'
import { migrateWorkspaceSettings } from './workspace-settings.ts'

const migrateWorkerColumns = (sql: SqlClient.SqlClient, named: (column: string) => boolean) =>
  Effect.gen(function* () {
    if (!named('coordinator')) {
      yield* sql`ALTER TABLE threads ADD COLUMN coordinator TEXT`
    }

    if (!named('read_only')) {
      yield* sql`ALTER TABLE threads ADD COLUMN read_only INTEGER NOT NULL DEFAULT 0`
    }
  })

const migrateInboxColumns = (sql: SqlClient.SqlClient, named: (column: string) => boolean) =>
  Effect.gen(function* () {
    if (!named('lifecycle')) {
      yield* sql`ALTER TABLE threads ADD COLUMN lifecycle TEXT`
    }

    if (!named('lifecycle_touched_at')) {
      yield* sql`ALTER TABLE threads ADD COLUMN lifecycle_touched_at INTEGER`
    }

    if (!named('read_sequence')) {
      yield* sql`ALTER TABLE threads ADD COLUMN read_sequence INTEGER NOT NULL DEFAULT 0`
    }
  })

const eventHistory = (sql: SqlClient.SqlClient) =>
  sql`SELECT 1 FROM pragma_table_info('thread_events') WHERE name = 'recorded_at'`

export const migrateThreadCatalog = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    const startRevision = sql`SELECT 1 FROM pragma_table_info('thread_starts') WHERE name = 'revision'`

    const schemaReady = sql`
      SELECT 1
      WHERE (SELECT COUNT(*) FROM pragma_table_info('threads') WHERE name IN ('project', 'origin_input', 'read_sequence', 'coordinator', 'account', 'archived_at', 'title', 'pinned_at', 'read_only', 'archived_checkout')) = 10
        AND NOT EXISTS (SELECT 1 FROM pragma_table_info('threads') WHERE name = 'tool_mode')
        AND (SELECT COUNT(*) FROM sqlite_schema WHERE type = 'table' AND name IN ('projects', 'reclaimed_worktrees', 'discarded_worktrees', 'automatic_branches', 'workspace_settings', 'thread_starts','memory_settings','memory_entries', 'task_worktrees')) = 9
        AND EXISTS (SELECT 1 FROM sqlite_schema WHERE type='trigger' AND name='forget_thread_memory')
        AND (SELECT COUNT(*) FROM pragma_table_info('threads') WHERE name IN ('thread_group', 'origin_group', 'lifecycle', 'lifecycle_touched_at')) = 4
        AND (NOT EXISTS (${eventHistory(sql)}) OR (SELECT COUNT(*) FROM sqlite_schema
          WHERE type = 'trigger' AND name IN ('touch_thread_lifecycle', 'wake_thread_lifecycle')) = 2)
        AND (SELECT COUNT(*) FROM sqlite_schema WHERE type = 'table' AND name IN ('coordination_settings', 'coordination_recipients', 'coordination_starts')) = 3
        AND EXISTS (SELECT 1 FROM sqlite_schema WHERE type='trigger' AND name='forget_thread_coordination')
        AND EXISTS (SELECT 1 FROM sqlite_schema WHERE type='index' AND name='coordination_senders')
        AND (SELECT COUNT(*) FROM sqlite_schema WHERE type = 'table' AND name IN ('storage_events', 'worktree_revisions', 'project_directories', 'worktree_placements')) = 4
        AND (SELECT COUNT(*) FROM sqlite_schema WHERE type = 'trigger'
          AND name IN ('trim_storage_events', 'reset_worktree_revision', 'reset_branch_revision', 'forget_worktree_revision', 'rename_branch_revision', 'forget_project_directory')) = 6
        AND EXISTS (SELECT 1 FROM pragma_table_info('discarded_worktrees') WHERE name = 'revision')
        AND EXISTS (${startRevision})
        AND EXISTS (SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'agent_thread_starts')
        AND (SELECT COUNT(*) FROM sqlite_schema WHERE type = 'index' AND name IN ('threads_origin_input', 'threads_coordinator', 'threads_project_cwd_archived')) = 3
        AND (SELECT COUNT(*) FROM pragma_table_info('projects') WHERE name IN ('name', 'removed_at')) = 2
    `.pipe(Effect.map((rows) => rows.length > 0))

    if (!(yield* schemaReady)) {
      yield* sql.withTransaction(
        Effect.gen(function* () {
          if (yield* schemaReady) {
            return
          }

          yield* sql`
            CREATE TABLE IF NOT EXISTS threads (
              id TEXT PRIMARY KEY NOT NULL,
              cwd TEXT NOT NULL,
              system_prompt TEXT NOT NULL,
              model TEXT NOT NULL,
              thinking TEXT NOT NULL,
              speed TEXT NOT NULL
            ) WITHOUT ROWID
          `

          yield* sql`
            CREATE TABLE IF NOT EXISTS thread_starts (
              id TEXT PRIMARY KEY NOT NULL,
              origin_input TEXT NOT NULL UNIQUE,
              request TEXT NOT NULL,
              started_at INTEGER NOT NULL,
              failure TEXT
            ) WITHOUT ROWID
          `

          if ((yield* startRevision).length === 0) {
            yield* sql`ALTER TABLE thread_starts ADD COLUMN revision INTEGER NOT NULL DEFAULT 0`
          }

          yield* sql`
            CREATE TABLE IF NOT EXISTS agent_thread_starts (
              id TEXT PRIMARY KEY NOT NULL,
              origin_input TEXT NOT NULL UNIQUE,
              allocation TEXT,
              request_digest TEXT
            ) WITHOUT ROWID
          `

          yield* migrateSavedProjects(sql)

          const columns = yield* sql<{
            readonly name: string
          }>`SELECT name FROM pragma_table_info('threads')`

          const named = (name: string) => columns.some((column) => column.name === name)

          if (!named('project')) {
            yield* sql`ALTER TABLE threads ADD COLUMN project TEXT`
          }

          if (!named('origin_input')) {
            yield* sql`ALTER TABLE threads ADD COLUMN origin_input TEXT`
          }

          if (!named('origin_group')) {
            yield* sql`ALTER TABLE threads ADD COLUMN origin_group TEXT`
          }

          yield* migrateInboxColumns(sql, named)

          if (!named('account')) {
            yield* sql`ALTER TABLE threads ADD COLUMN account TEXT`
          }

          yield* migrateWorkerColumns(sql, named)

          if (!named('archived_checkout')) {
            yield* sql`ALTER TABLE threads ADD COLUMN archived_checkout TEXT`
          }

          yield* createTaskWorktrees(sql)

          yield* migrateThreadArchives(sql, named('archived_at'))

          yield* migrateThreadBranches(sql)

          yield* migrateWorkspaceSettings(sql)

          yield* migrateThreadStorage(sql)

          yield* migrateThreadOrganization(sql, named)

          if ((yield* eventHistory(sql)).length) {
            yield* installLifecycleEvents(sql)
          }

          yield* migrateMemory(sql)

          yield* migrateCoordination(sql, named('thread_group'))

          if (named('tool_mode')) {
            yield* sql`ALTER TABLE threads DROP COLUMN tool_mode`
          }

          yield* sql`CREATE UNIQUE INDEX IF NOT EXISTS threads_origin_input ON threads (origin_input)`

          yield* sql`CREATE INDEX IF NOT EXISTS threads_coordinator ON threads (coordinator) WHERE coordinator IS NOT NULL`

          yield* sql`CREATE INDEX IF NOT EXISTS threads_project_cwd_archived ON threads (project, cwd, archived_at)`
        }),
      )
    }

    yield* healGroups(sql).pipe(Effect.ignore({ log: 'Warn' }))
  })
