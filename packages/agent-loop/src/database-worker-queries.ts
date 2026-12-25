import type { Database } from 'bun:sqlite'

import type { ThreadId } from '@harness/contracts/ids'
import { WorkspaceCheckpoint } from '@harness/contracts/workspace-sync'
import { Schema } from 'effect'

import { workspaceListRow } from './database-protocol.ts'
import type {
  TaskProgressRow,
  WorkspaceBaseCursor,
  WorkspaceSnapshotData,
  WorkspaceStartRow,
  WorkspaceThreadRow,
} from './database-protocol.ts'
import { openTaskRunsSql, threadTaskProgressSql, workerTaskMode } from './open-task-runs.ts'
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
  readonly threads: boolean
  readonly starts: boolean
  readonly events: boolean
  readonly groups: boolean
  readonly lifecycle: boolean
  readonly workspaceState: boolean
  readonly journal: boolean
}

type WorkspaceCache = {
  schemaVersion: number
  tables: WorkspaceTables
  startsSql: string | null
  threadsSql: string | null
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
): ReadonlyArray<TaskProgressRow> | null => {
  const version = schemaVersion(db)

  if (cache.task === null || cache.task.schemaVersion !== version) {
    cache.task = { schemaVersion: version, mode: workerTaskMode(db) }
  }

  if (cache.task.mode === 'Empty') {
    return []
  }

  if (cache.task.mode === 'Fallback') {
    return null
  }

  if (threads === null) {
    return db.query<TaskProgressRow, []>(openTaskRunsSql(true)).all()
  }

  return db
    .query<TaskProgressRow, [string]>(threadTaskProgressSql(true))
    .all(JSON.stringify(threads))
}

const inspectWorkspaceTables = (db: Database): WorkspaceTables => {
  const triggerList = workspaceStateTriggers.map((name) => `'${name}'`).join(', ')

  const rows = db
    .query<{ readonly name: string }, []>(
      `SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('threads', 'thread_events', 'thread_starts', 'thread_workspace_state')
      UNION ALL SELECT name FROM sqlite_schema WHERE type = 'trigger' AND tbl_name = 'thread_events' AND name IN (${triggerList})
      UNION ALL SELECT 'journal' FROM pragma_table_info('workspace_change_cursor') state, pragma_table_info('workspace_changes') change
        WHERE state.name = 'epoch' AND change.name = 'sequence'
      UNION ALL SELECT 'threads.thread_group' FROM pragma_table_info('threads') WHERE name = 'thread_group'
      UNION ALL SELECT 'threads.lifecycle' FROM pragma_table_info('threads') WHERE name = 'lifecycle'`,
    )
    .all()

  const names = new Set(rows.map(({ name }) => name))

  return {
    threads: names.has('threads'),
    starts: names.has('thread_starts'),
    events: names.has('thread_events'),
    groups: names.has('threads.thread_group'),
    lifecycle: names.has('threads.lifecycle'),
    journal: names.has('journal'),
    workspaceState:
      names.has('thread_workspace_state') &&
      workspaceStateTriggers.every((trigger) => names.has(trigger)),
  }
}

const buildStartsSql = (tables: WorkspaceTables): string | null => {
  if (!tables.starts) {
    return null
  }

  return `
    SELECT s.id, s.request, s.started_at AS startedAt, s.failure,
      s.revision, p.name AS projectName
    FROM thread_starts s
    LEFT JOIN projects p ON p.path = json_extract(s.request, '$.project')
    WHERE p.removed_at IS NULL
  `
}

const project = 'COALESCE(t.project, t.cwd)'

const threadColumnsSql = (tables: WorkspaceTables) => {
  const title = tables.events ? 'COALESCE(t.title, ws.derived_title)' : 't.title'
  const threadGroup = tables.groups ? 't.thread_group' : 'NULL'
  const lifecycle = tables.lifecycle ? 't.lifecycle' : 'NULL'

  return `t.id, t.cwd, ${project} AS project, p.name AS projectName,
      t.model, t.thinking, ${title} AS title,
      t.read_sequence AS readSequence, t.coordinator,
      t.archived_at AS archivedAt, t.pinned_at AS pinnedAt, ${threadGroup} AS threadGroup,
      ${lifecycle} AS lifecycle`
}

const listedColumnsSql = (tables: WorkspaceTables) =>
  [
    'id, cwd, model, thinking, project, title, read_sequence, coordinator, archived_at, pinned_at',
    tables.groups && 'thread_group',
    tables.lifecycle && 'lifecycle',
  ]
    .filter(Boolean)
    .join(', ')

const stateColumnsSql = (events: boolean) =>
  events
    ? `ws.last_activity_at AS lastActivityAt, COALESCE(ws.settled_kind, 'Idle') AS settledKind,
      ws.completed_sequence AS completedSequence, ws.run_started_at AS runStartedAt,
      COALESCE(ws.last_sequence, 0) AS lifecycleSequence`
    : "NULL AS lastActivityAt, 'Idle' AS settledKind, NULL AS completedSequence, NULL AS runStartedAt, 0 AS lifecycleSequence"

const buildThreadsSql = (tables: WorkspaceTables): string | null => {
  if (!tables.threads) {
    return null
  }

  const submitted = tables.starts
    ? 'NOT EXISTS (SELECT 1 FROM thread_starts s WHERE s.id = t.id)'
    : '1'

  const stateJoin = tables.events
    ? 'LEFT JOIN thread_workspace_state ws ON ws.thread_id = t.id'
    : ''

  return `
    WITH t AS MATERIALIZED (
      SELECT ${listedColumnsSql(tables)}
      FROM threads t
      WHERE NOT EXISTS (SELECT 1 FROM projects r WHERE r.path = ${project} AND r.removed_at IS NOT NULL)
        AND ${submitted}
      ORDER BY id
    )
    SELECT
      ${threadColumnsSql(tables)},
      ${stateColumnsSql(tables.events)}
    FROM t
    LEFT JOIN projects p ON p.path = ${project}
    ${stateJoin}
    ORDER BY ${project}, t.id
  `
}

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
    tables,
    startsSql: buildStartsSql(tables),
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
  { schemaVersion: schema, threadsSql }: WorkspaceCache,
  checkpoint: WorkspaceCheckpoint | undefined,
  after: WorkspaceBaseCursor | null,
) => {
  if (!checkpoint || threadsSql === null || after?.schema !== schema) {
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

    const starts =
      entry.startsSql === null ? [] : db.query<WorkspaceStartRow, []>(entry.startsSql).all()

    const changes = readChangedThreads(db, entry, checkpoint, after)

    if (changes) {
      return { _tag: 'WorkspaceChanges', starts, ...changes } as const
    }

    const rows =
      entry.threadsSql === null ? [] : db.query<WorkspaceThreadRow, []>(entry.threadsSql).all()

    const snapshot: WorkspaceSnapshotData = {
      starts,
      rows: rows.map(workspaceListRow),
      ...(checkpoint && { checkpoint }),
    }

    return { _tag: 'WorkspaceSnapshot', schema: entry.schemaVersion, snapshot } as const
  })()
