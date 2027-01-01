import { installRooms, roomsReady } from '@harness/agent-loop/room-schema'
import { installLifecycleEvents } from '@harness/agent-loop/thread-store'
import { Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

import { migrateCoordination } from './coordination-schema.ts'
import { migrateMemory } from './memory-schema.ts'
import { migrateSavedProjects } from './saved-projects.ts'
import { migrateSideChats } from './side-chats.ts'
import { createTaskWorktrees } from './task-worktrees.ts'
import { migrateThreadArchives } from './thread-archives.ts'
import { migrateThreadBranches } from './thread-branches.ts'
import { healGroups } from './thread-groups.ts'
import { migrateThreadParticipants } from './thread-participants.ts'
import { migrateThreadPositions } from './thread-positions.ts'
import { migrateThreadStorage } from './thread-storage.ts'
import { migrateWorkspaceSettings } from './workspace-settings.ts'
import { migrateWorktreeRemovals } from './worktree-removals.ts'

const migrateInboxColumns = (sql: SqlClient.SqlClient, named: (column: string) => boolean) =>
  Effect.gen(function* () {
    if (!named('lifecycle')) {
      yield* sql`ALTER TABLE threads ADD COLUMN lifecycle TEXT`
    }

    if (!named('lifecycle_touched_at')) {
      yield* sql`ALTER TABLE threads ADD COLUMN lifecycle_touched_at INTEGER`
    }
  })

const eventHistory = (sql: SqlClient.SqlClient) =>
  sql`SELECT 1 FROM pragma_table_info('thread_events') WHERE name = 'recorded_at'`

export const migrateThreadCatalog = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    const schemaReady = sql`
      SELECT 1
      WHERE (SELECT COUNT(*) FROM pragma_table_info('threads') WHERE name IN ('read_only', 'archived_checkout', 'shared_branch_owner', 'shared_branch_token')) = 4
        AND (SELECT COUNT(*) FROM sqlite_schema WHERE type = 'table' AND name IN ('projects', 'reclaimed_worktrees', 'discarded_worktrees', 'automatic_branches', 'workspace_settings', 'thread_starts','memory_settings','memory_entries', 'task_worktrees', 'removed_worktrees')) = 10
        AND EXISTS (SELECT 1 FROM sqlite_schema WHERE type='trigger' AND name='forget_thread_memory')
        AND (SELECT COUNT(*) FROM pragma_table_info('threads') WHERE name IN ('thread_group', 'origin_group', 'lifecycle', 'lifecycle_touched_at', 'position')) = 5
        AND (SELECT COUNT(*) FROM sqlite_schema WHERE type = 'trigger' AND name IN ('place_new_thread', 'raise_thread')) = 2
        AND (NOT EXISTS (${eventHistory(sql)}) OR (SELECT COUNT(*) FROM sqlite_schema
          WHERE type = 'trigger' AND name IN ('touch_thread_lifecycle', 'wake_thread_lifecycle')) = 2)
        AND (SELECT COUNT(*) FROM sqlite_schema WHERE type = 'table' AND name IN ('coordination_settings', 'coordination_recipients', 'coordination_starts')) = 3
        AND EXISTS (SELECT 1 FROM sqlite_schema WHERE type='trigger' AND name='forget_thread_coordination')
        AND EXISTS (SELECT 1 FROM sqlite_schema WHERE type='index' AND name='coordination_senders')
        AND (SELECT COUNT(*) FROM sqlite_schema WHERE type='table' AND name IN ('thread_participants', 'retired_participants', 'participant_creations')) = 3
        AND (SELECT COUNT(*) FROM sqlite_schema WHERE type='index' AND name IN ('participants_by_conversation', 'thread_participants_by_creation', 'retired_participants_by_creation')) = 3
        AND EXISTS (SELECT 1 FROM sqlite_schema WHERE type='trigger' AND name='forget_thread_participants')
        AND (SELECT COUNT(*) FROM sqlite_schema WHERE type = 'table' AND name IN ('storage_events', 'worktree_revisions', 'project_directories', 'worktree_placements')) = 4
        AND (SELECT COUNT(*) FROM sqlite_schema WHERE type = 'trigger'
          AND name IN ('trim_storage_events', 'reset_worktree_revision', 'reset_branch_revision', 'forget_worktree_revision', 'rename_branch_revision', 'forget_project_directory')) = 6
        AND EXISTS (SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'agent_thread_starts')
        AND (SELECT COUNT(*) FROM pragma_table_info('threads') WHERE name IN ('side_access', 'side_finished_at', 'inherited_from', 'inherited_through')) = 4
        AND EXISTS (SELECT 1 FROM sqlite_schema WHERE type = 'index' AND name = 'threads_inherited_from')
        AND (SELECT COUNT(*) FROM sqlite_schema WHERE type = 'index' AND name IN ('threads_origin_input', 'threads_coordinator', 'threads_project_cwd_archived', 'threads_group', 'threads_position')) = 5
    `.pipe(Effect.flatMap((rows) => (rows.length > 0 ? roomsReady(sql) : Effect.succeed(false))))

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
              speed TEXT NOT NULL,
              project TEXT,
              origin_input TEXT,
              read_sequence INTEGER NOT NULL DEFAULT 0,
              account TEXT,
              coordinator TEXT,
              archived_at INTEGER,
              title TEXT,
              pinned_at INTEGER
            ) WITHOUT ROWID
          `

          yield* sql`
            CREATE TABLE IF NOT EXISTS thread_starts (
              id TEXT PRIMARY KEY NOT NULL,
              origin_input TEXT NOT NULL UNIQUE,
              request TEXT NOT NULL,
              started_at INTEGER NOT NULL,
              failure TEXT,
              revision INTEGER NOT NULL DEFAULT 0
            ) WITHOUT ROWID
          `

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

          if (!named('origin_group')) {
            yield* sql`ALTER TABLE threads ADD COLUMN origin_group TEXT`
          }

          yield* migrateInboxColumns(sql, named)

          yield* migrateThreadPositions(sql, named('position'))

          if (!named('read_only')) {
            yield* sql`ALTER TABLE threads ADD COLUMN read_only INTEGER NOT NULL DEFAULT 0`
          }

          if (!named('archived_checkout')) {
            yield* sql`ALTER TABLE threads ADD COLUMN archived_checkout TEXT`
          }

          if (!named('shared_branch_owner')) {
            yield* sql`ALTER TABLE threads ADD COLUMN shared_branch_owner TEXT`
          }

          if (!named('shared_branch_token')) {
            yield* sql`ALTER TABLE threads ADD COLUMN shared_branch_token TEXT`
          }

          yield* createTaskWorktrees(sql)

          yield* migrateSideChats(sql, named)

          yield* migrateThreadArchives(sql)

          yield* migrateWorktreeRemovals(sql)

          yield* migrateThreadBranches(sql)

          yield* migrateWorkspaceSettings(sql)

          yield* migrateThreadStorage(sql)

          if ((yield* eventHistory(sql)).length) {
            yield* installLifecycleEvents(sql)
          }

          yield* migrateMemory(sql)

          yield* migrateCoordination(sql, named('thread_group'))

          yield* migrateThreadParticipants(sql)

          yield* installRooms(sql)

          yield* sql`CREATE UNIQUE INDEX IF NOT EXISTS threads_origin_input ON threads (origin_input)`

          yield* sql`CREATE INDEX IF NOT EXISTS threads_coordinator ON threads (coordinator) WHERE coordinator IS NOT NULL`

          yield* sql`CREATE INDEX IF NOT EXISTS threads_project_cwd_archived ON threads (project, cwd, archived_at)`

          yield* sql`CREATE INDEX IF NOT EXISTS threads_group ON threads (json_extract(thread_group, '$.id')) WHERE json_valid(thread_group)`
        }),
      )
    }

    yield* healGroups(sql).pipe(Effect.ignore({ log: 'Warn' }))
  })
