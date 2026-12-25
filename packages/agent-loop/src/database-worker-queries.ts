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
import {
  workerProgressIndex,
  workerProgressPredicate,
  workerTaskProjection,
} from './open-task-runs.ts'
import { workspaceStateTriggers } from './thread-workspace-state.ts'
import {
  changedKeysSql,
  completeChanges,
  latestWorkspaceChange,
  replayDistance,
} from './workspace-change-journal.ts'

type TaskCache = {
  schemaVersion: number
  mode: 'Empty' | 'Ready' | 'Fallback'
}

type WorkspaceTables = {
  readonly threads: boolean
  readonly starts: boolean
  readonly startRevision: boolean
  readonly events: boolean
  readonly projects: boolean
  readonly readSequence: boolean
  readonly coordinator: boolean
  readonly archived: boolean
  readonly projectNames: boolean
  readonly titles: boolean
  readonly pins: boolean
  readonly groups: boolean
  readonly lifecycle: boolean
  readonly removals: boolean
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

const priorTaskIndexes = ['thread_events_task_waits', 'thread_events_task_progress']

const openTaskRunsSql = `
  SELECT open.thread_id AS threadId, (
    SELECT sequence FROM thread_events WHERE thread_id = open.thread_id
    ORDER BY sequence DESC LIMIT 1
  ) AS sequence
  FROM thread_open_task_runs open
  ORDER BY open.thread_id
`

const threadTaskProgressSql = `
  WITH progress AS MATERIALIZED (
    SELECT worker.value AS threadId, (
      SELECT sequence FROM thread_events
      INDEXED BY thread_events_worker_progress
      WHERE thread_id = worker.value AND ${workerProgressPredicate}
      ORDER BY sequence DESC LIMIT 1
    ) AS sequence
    FROM json_each(?) worker GROUP BY worker.value
  )
  SELECT threadId, sequence FROM progress WHERE sequence IS NOT NULL ORDER BY threadId
`

const schemaVersion = (db: Database): number => {
  const row = db.query<{ schema_version: number }, []>('PRAGMA schema_version').get()

  return row?.schema_version ?? 0
}

const inspectTaskMode = (db: Database): TaskCache['mode'] => {
  const indexNames = [workerProgressIndex, ...priorTaskIndexes]
  const indexList = indexNames.map((name) => `'${name}'`).join(', ')

  const indexes = db
    .query<{ readonly name: string; readonly outdated: number }, []>(
      `SELECT i.name, i.name = '${workerProgressIndex}' AND NOT EXISTS (
        SELECT 1 FROM pragma_index_info(i.name) WHERE name = 'payload'
      ) AS outdated
      FROM sqlite_schema i WHERE i.type = 'index' AND i.name IN (${indexList})`,
    )
    .all()

  const projection = workerTaskProjection(db)

  if (indexes.length === 0 && projection === 'Missing') {
    return 'Empty'
  }

  const current = indexes.some(({ name, outdated }) => name === workerProgressIndex && !outdated)

  return current && projection === 'Ready' ? 'Ready' : 'Fallback'
}

export const readTaskProgressWorker = (
  db: Database,
  cache: WorkerQueryCache,
  threads: ReadonlyArray<ThreadId> | null,
): ReadonlyArray<TaskProgressRow> | null => {
  const version = schemaVersion(db)

  if (cache.task === null || cache.task.schemaVersion !== version) {
    cache.task = { schemaVersion: version, mode: inspectTaskMode(db) }
  }

  if (cache.task.mode === 'Empty') {
    return []
  }

  if (cache.task.mode === 'Fallback') {
    return null
  }

  if (threads === null) {
    return db.query<TaskProgressRow, []>(openTaskRunsSql).all()
  }

  return db.query<TaskProgressRow, [string]>(threadTaskProgressSql).all(JSON.stringify(threads))
}

const inspectWorkspaceTables = (db: Database): WorkspaceTables => {
  const triggerList = workspaceStateTriggers.map((name) => `'${name}'`).join(', ')

  const rows = db
    .query<{ readonly name: string }, []>(
      `SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('threads', 'thread_events', 'thread_starts', 'thread_workspace_state')
      UNION ALL SELECT name FROM sqlite_schema WHERE type = 'trigger' AND tbl_name = 'thread_events' AND name IN (${triggerList})
      UNION ALL SELECT 'journal' FROM pragma_table_info('workspace_change_cursor') state, pragma_table_info('workspace_changes') change
        WHERE state.name = 'epoch' AND change.name = 'sequence'
      UNION ALL SELECT 'thread_workspace_state.' || name FROM pragma_table_info('thread_workspace_state') WHERE name IN ('last_terminal', 'last_sequence')
      UNION ALL SELECT 'thread_starts.revision' FROM pragma_table_info('thread_starts') WHERE name = 'revision'
      UNION ALL SELECT 'threads.project' FROM pragma_table_info('threads') WHERE name = 'project'
      UNION ALL SELECT 'threads.read_sequence' FROM pragma_table_info('threads') WHERE name = 'read_sequence'
      UNION ALL SELECT 'threads.coordinator' FROM pragma_table_info('threads') WHERE name = 'coordinator'
      UNION ALL SELECT 'threads.archived_at' FROM pragma_table_info('threads') WHERE name = 'archived_at'
      UNION ALL SELECT 'projects.name' FROM pragma_table_info('projects') WHERE name = 'name'
      UNION ALL SELECT 'threads.title' FROM pragma_table_info('threads') WHERE name = 'title'
      UNION ALL SELECT 'threads.pinned_at' FROM pragma_table_info('threads') WHERE name = 'pinned_at'
      UNION ALL SELECT 'threads.thread_group' FROM pragma_table_info('threads') WHERE name = 'thread_group'
      UNION ALL SELECT 'threads.lifecycle' FROM pragma_table_info('threads') WHERE name = 'lifecycle'
      UNION ALL SELECT 'projects.removed_at' FROM pragma_table_info('projects') WHERE name = 'removed_at'`,
    )
    .all()

  const names = new Set(rows.map(({ name }) => name))

  const hasStateTable =
    names.has('thread_workspace_state') &&
    names.has('thread_workspace_state.last_terminal') &&
    names.has('thread_workspace_state.last_sequence')

  const hasAllTriggers = workspaceStateTriggers.every((trigger) => names.has(trigger))

  return {
    threads: names.has('threads'),
    starts: names.has('thread_starts'),
    startRevision: names.has('thread_starts.revision'),
    events: names.has('thread_events'),
    projects: names.has('threads.project'),
    readSequence: names.has('threads.read_sequence'),
    coordinator: names.has('threads.coordinator'),
    archived: names.has('threads.archived_at'),
    projectNames: names.has('projects.name'),
    titles: names.has('threads.title'),
    pins: names.has('threads.pinned_at'),
    groups: names.has('threads.thread_group'),
    lifecycle: names.has('threads.lifecycle'),
    removals: names.has('projects.removed_at'),
    journal: names.has('journal'),
    workspaceState: hasStateTable && hasAllTriggers,
  }
}

const buildStartsSql = (tables: WorkspaceTables): string | null => {
  if (!tables.starts) {
    return null
  }

  const revision = tables.startRevision ? 's.revision' : '0'
  const projectName = tables.projectNames ? 'p.name' : 'NULL'

  const joinProjects =
    tables.projectNames || tables.removals
      ? "LEFT JOIN projects p ON p.path = json_extract(s.request, '$.project')"
      : ''

  const listed = tables.removals ? 'p.removed_at IS NULL' : '1'

  return `
    SELECT s.id, s.request, s.started_at AS startedAt, s.failure,
      ${revision} AS revision, ${projectName} AS projectName
    FROM thread_starts s
    ${joinProjects}
    WHERE ${listed}
  `
}

const buildTitleSql = (tables: WorkspaceTables) => {
  if (tables.titles && tables.events) {
    return 'COALESCE(t.title, ws.derived_title)'
  }

  if (tables.titles) {
    return 't.title'
  }

  return tables.events ? 'ws.derived_title' : 'NULL'
}

const threadColumnsSql = (tables: WorkspaceTables, project: string) => {
  const projectName = tables.projectNames ? 'p.name' : 'NULL'
  const title = buildTitleSql(tables)
  const readSequence = tables.readSequence ? 't.read_sequence' : '0'
  const coordinator = tables.coordinator ? 't.coordinator' : 'NULL'
  const archivedAt = tables.archived ? 't.archived_at' : 'NULL'
  const pinnedAt = tables.pins ? 't.pinned_at' : 'NULL'
  const threadGroup = tables.groups ? 't.thread_group' : 'NULL'
  const lifecycle = tables.lifecycle ? 't.lifecycle' : 'NULL'

  return `t.id, t.cwd, ${project} AS project, ${projectName} AS projectName,
      t.model, t.thinking, ${title} AS title,
      ${readSequence} AS readSequence, ${coordinator} AS coordinator,
      ${archivedAt} AS archivedAt, ${pinnedAt} AS pinnedAt, ${threadGroup} AS threadGroup,
      ${lifecycle} AS lifecycle`
}

const listedColumnsSql = (tables: WorkspaceTables) =>
  [
    'id, cwd, model, thinking',
    tables.projects && 'project',
    tables.titles && 'title',
    tables.readSequence && 'read_sequence',
    tables.coordinator && 'coordinator',
    tables.archived && 'archived_at',
    tables.pins && 'pinned_at',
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

  const project = tables.projects ? 'COALESCE(t.project, t.cwd)' : 't.cwd'

  const joinProjects = tables.projectNames ? `LEFT JOIN projects p ON p.path = ${project}` : ''

  const listed = tables.removals
    ? `NOT EXISTS (SELECT 1 FROM projects r WHERE r.path = ${project} AND r.removed_at IS NOT NULL)`
    : '1'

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
      WHERE ${listed} AND ${submitted}
      ORDER BY id
    )
    SELECT
      ${threadColumnsSql(tables, project)},
      ${stateColumnsSql(tables.events)}
    FROM t
    ${joinProjects}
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

const countThreads = (db: Database) =>
  db.query<{ readonly threads: number }, []>('SELECT count(*) AS threads FROM threads').get()
    ?.threads ?? 0

const readChangedThreads = (
  db: Database,
  { schemaVersion: schema, threadsSql }: WorkspaceCache,
  checkpoint: WorkspaceCheckpoint | undefined,
  after: WorkspaceBaseCursor | null,
  threads: number,
) => {
  if (!checkpoint || threadsSql === null || after?.schema !== schema || after.threads !== threads) {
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

    const threads = entry.tables.threads ? countThreads(db) : 0
    const changes = readChangedThreads(db, entry, checkpoint, after, threads)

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

    return { _tag: 'WorkspaceSnapshot', schema: entry.schemaVersion, threads, snapshot } as const
  })()
