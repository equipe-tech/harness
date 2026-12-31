import type { Database } from 'bun:sqlite'

import type { ThreadId } from '@harness/contracts/ids'
import { WorkspaceCheckpoint } from '@harness/contracts/workspace-sync'
import { Schema } from 'effect'

import { heldWaitsSql, heldRoomWaitSql } from './background-waits.ts'
import { workspaceListRow } from './database-protocol.ts'
import type {
  TaskProgressRow,
  WorkspaceBaseCursor,
  WorkspaceSnapshotData,
  WorkspaceStartRow,
  WorkspaceThreadRow,
} from './database-protocol.ts'
import { openTaskRunsSql, threadTaskProgressSql, workerTaskMode } from './open-task-runs.ts'
import { threadStartGroupSql } from './thread-start-group.ts'
import { workspaceStateTriggers } from './thread-workspace-state.ts'
import {
  changedKeysSql,
  completeChanges,
  latestWorkspaceChange,
  replayDistance,
} from './workspace-change-journal.ts'

type TaskCache = {
  schemaVersion: number
  mode: ReturnType<typeof workerTaskMode>
}

type WorkspaceTables = {
  readonly events: boolean
  readonly workspaceState: boolean
  readonly journal: boolean
  readonly waits: boolean
  readonly roomWatches: boolean
  readonly sideChats: boolean
  readonly captain: boolean
}

type WorkspaceCache = {
  schemaVersion: number
  utf8: boolean
  tables: WorkspaceTables
  threadsSql: string
}

type WorkerQueryCache = {
  task: TaskCache | null
  workspace: WorkspaceCache | null
}

export const makeWorkerQueryCache = (): WorkerQueryCache => ({
  task: null,
  workspace: null,
})

const schemaVersion = (db: Database): number => {
  const row = db.query<{ schema_version: number }, []>('PRAGMA schema_version').get()

  return row?.schema_version ?? 0
}

export const readTaskProgressWorker = (
  db: Database,
  cache: WorkerQueryCache,
  threads: ReadonlyArray<ThreadId> | null,
): ReadonlyArray<TaskProgressRow> | null =>
  db.transaction(() => {
    const version = schemaVersion(db)

    if (cache.task === null || cache.task.schemaVersion !== version) {
      cache.task = { schemaVersion: version, mode: workerTaskMode(db) }
    }

    const { mode } = cache.task

    if (mode === 'Empty') {
      return []
    }

    if (!mode.projected || !mode.index) {
      return null
    }

    if (threads === null) {
      return db.query<TaskProgressRow, []>(openTaskRunsSql(true)).all()
    }

    return db
      .query<TaskProgressRow, [string]>(threadTaskProgressSql(mode.index))
      .all(JSON.stringify(threads))
  })()

const usesUtf8 = (db: Database) =>
  db.query("SELECT 1 FROM pragma_encoding WHERE encoding = 'UTF-8'").get() !== null

const inspectWorkspaceTables = (db: Database): WorkspaceTables => {
  const triggerList = workspaceStateTriggers.map((name) => `'${name}'`).join(', ')

  const rows = db
    .query<{ readonly name: string }, []>(
      `SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('thread_events', 'thread_workspace_state', 'background_waits', 'request_waits')
      UNION ALL SELECT name FROM sqlite_schema WHERE type = 'trigger' AND tbl_name = 'thread_events' AND name IN (${triggerList})
      UNION ALL SELECT 'journal' FROM pragma_table_info('workspace_change_cursor') state, pragma_table_info('workspace_changes') change
        WHERE state.name = 'epoch' AND change.name = 'sequence'
      UNION ALL SELECT 'background_waits.watch' FROM pragma_table_info('background_waits') WHERE name = 'watch'
      UNION ALL SELECT 'side_chats' FROM pragma_table_info('threads') WHERE name = 'side_finished_at'
      UNION ALL SELECT 'captain' FROM pragma_table_info('threads') WHERE name = 'captain'`,
    )
    .all()

  const names = new Set(rows.map(({ name }) => name))
  const waits = names.has('background_waits') && names.has('request_waits')

  return {
    events: names.has('thread_events'),
    journal: names.has('journal'),
    waits,
    roomWatches: waits && names.has('background_waits.watch'),
    sideChats: names.has('side_chats'),
    captain: names.has('captain'),
    workspaceState:
      names.has('thread_workspace_state') &&
      workspaceStateTriggers.every((trigger) => names.has(trigger)),
  }
}

const startsSql = `
  SELECT s.id, s.request, s.started_at AS startedAt, s.failure,
    s.revision AS revision, p.name AS projectName, ${threadStartGroupSql} AS threadGroup
  FROM thread_starts s
  LEFT JOIN projects p ON p.path = json_extract(s.request, '$.project')
  WHERE p.removed_at IS NULL
`

const stateColumnsSql = (events: boolean) =>
  events
    ? `COALESCE(t.title, ws.derived_title) AS title,
      ws.last_activity_at AS lastActivityAt, COALESCE(ws.settled_kind, 'Idle') AS settledKind,
      ws.completed_sequence AS completedSequence, ws.run_started_at AS runStartedAt,
      COALESCE(ws.last_sequence, 0) AS lifecycleSequence`
    : `t.title AS title, NULL AS lastActivityAt, 'Idle' AS settledKind,
      NULL AS completedSequence, NULL AS runStartedAt, 0 AS lifecycleSequence`

const project = 'COALESCE(t.project, t.cwd)'

const buildThreadsSql = ({ events, waits, roomWatches, sideChats, captain }: WorkspaceTables) => `
  WITH t AS MATERIALIZED (
    SELECT id, cwd, model, thinking, project, title, read_sequence, coordinator, archived_at,
      pinned_at, thread_group, lifecycle, position, ${captain ? 'captain' : 'NULL AS captain'},
      ${sideChats ? 'side_access, side_finished_at' : 'NULL AS side_access, NULL AS side_finished_at'}
    FROM threads t
    WHERE NOT EXISTS (SELECT 1 FROM projects r WHERE r.path = ${project} AND r.removed_at IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM thread_starts s WHERE s.id = t.id)
    ORDER BY id
  )
  SELECT
    t.id, t.cwd, ${project} AS project, p.name AS projectName, t.model, t.thinking,
    t.read_sequence AS readSequence, t.coordinator AS coordinator,
    t.captain,
    ${
      captain && sideChats
        ? `CASE WHEN t.side_access IS NOT NULL AND EXISTS (
      SELECT 1 FROM main.threads parent WHERE parent.id = t.coordinator AND parent.captain IS NOT NULL
    ) THEN 'ReadOnly' ELSE t.side_access END`
        : 't.side_access'
    } AS sideAccess,
    t.side_finished_at AS sideFinishedAt,
    t.archived_at AS archivedAt, t.pinned_at AS pinnedAt, t.thread_group AS threadGroup,
    t.lifecycle AS lifecycle, t.position AS position, ${waits ? heldWaitsSql('t.id') : 'NULL'} AS waits,
    ${roomWatches ? heldRoomWaitSql('t.id') : 'NULL'} AS heldRoomWait,
    ${stateColumnsSql(events)}
  FROM t
  LEFT JOIN projects p ON p.path = ${project}
  ${events ? 'LEFT JOIN thread_workspace_state ws ON ws.thread_id = t.id' : ''}
  ORDER BY ${project}, t.id
`

const changedThreadsSql = (threadsSql: string) => `
  WITH threads AS (SELECT * FROM main.threads WHERE id IN (SELECT value FROM json_each(?)))
  SELECT * FROM (${threadsSql})
`

const resolveWorkspaceCache = (db: Database, cache: WorkerQueryCache): WorkspaceCache => {
  const version = schemaVersion(db)

  if (cache.workspace !== null && cache.workspace.schemaVersion === version) {
    return cache.workspace
  }

  const tables = inspectWorkspaceTables(db)

  cache.workspace = {
    schemaVersion: version,
    utf8: usesUtf8(db),
    tables,
    threadsSql: buildThreadsSql(tables),
  }

  return cache.workspace
}

const isCheckpoint = Schema.is(WorkspaceCheckpoint)

const readCheckpoint = (db: Database) => {
  const rows = db
    .query(
      `SELECT epoch, ${latestWorkspaceChange} AS sequence FROM workspace_change_cursor LIMIT 2`,
    )
    .all()

  return rows.length === 1 && isCheckpoint(rows[0]) ? rows[0] : undefined
}

export const readWorkspaceCheckpoint = (db: Database, cache: WorkerQueryCache) =>
  resolveWorkspaceCache(db, cache).tables.journal ? readCheckpoint(db) : undefined

const readChangedThreads = (
  db: Database,
  { schemaVersion: schema, utf8, threadsSql }: WorkspaceCache,
  checkpoint: WorkspaceCheckpoint | undefined,
  after: WorkspaceBaseCursor | null,
) => {
  if (!utf8 || !checkpoint || after?.schema !== schema) {
    return null
  }

  const distance = replayDistance(checkpoint, after.checkpoint)

  if (!distance) {
    return null
  }

  const changes = completeChanges(
    db
      .query<unknown, [number, number]>(changedKeysSql)
      .all(checkpoint.sequence - distance, checkpoint.sequence),
    distance,
  )

  if (!changes || changes.some(({ kind }) => kind !== 'Thread')) {
    return null
  }

  const changed = changes.map(({ id }) => id)

  const rows = db
    .query<WorkspaceThreadRow, [string]>(changedThreadsSql(threadsSql))
    .all(JSON.stringify(changed))

  return { changed, rows: rows.map(workspaceListRow), checkpoint }
}

export const readWorkspaceSnapshotWorker = (
  db: Database,
  cache: WorkerQueryCache,
  after: WorkspaceBaseCursor | null,
) =>
  db.transaction(() => {
    const entry = resolveWorkspaceCache(db, cache)

    if (entry.tables.events && !entry.tables.workspaceState) {
      return null
    }

    const checkpoint = entry.tables.journal ? readCheckpoint(db) : undefined

    const starts = db.query<WorkspaceStartRow, []>(startsSql).all()
    const changes = readChangedThreads(db, entry, checkpoint, after)

    if (changes) {
      return { _tag: 'WorkspaceChanges', starts, ...changes } as const
    }

    const rows = db.query<WorkspaceThreadRow, []>(entry.threadsSql).all()

    const snapshot: WorkspaceSnapshotData = {
      starts,
      rows: rows.map(workspaceListRow),
      ...(checkpoint && { checkpoint }),
    }

    return { _tag: 'WorkspaceSnapshot', schema: entry.schemaVersion, snapshot } as const
  })()
