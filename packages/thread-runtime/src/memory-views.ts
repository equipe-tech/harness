import { ThreadId } from '@harness/contracts/ids'
import { MemoryEntry, MemoryPolicy, MemorySource, privateMemory } from '@harness/contracts/memory'
import type { MemoryScope } from '@harness/contracts/memory'
import { Effect, Predicate, Schema } from 'effect'
import type { SqlClient, Statement } from 'effect/sql'
import type { SqlError } from 'effect/sql/SqlError'

import { ordinaryRow, workerRow } from './thread-relation.ts'

const StoredPolicy = Schema.Struct({
  ...MemoryPolicy.fields,
  enabled: Schema.BooleanFromBit,
  workers: Schema.BooleanFromBit,
})

const decodePolicies = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      version: Schema.NonEmptyString,
      ...StoredPolicy.fields,
    }),
  ),
)

const decodeEntries = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      ...MemoryEntry.fields,
      scope: Schema.String,
      available: Schema.BooleanFromBit,
      source: Schema.NullOr(Schema.fromJsonString(MemorySource)),
    }),
  ),
)

export const topicIdentity = (topic: string) =>
  topic.normalize('NFKC').replaceAll(/\s+/gu, ' ').trim().toLowerCase()

const noteColumns = (sql: SqlClient.SqlClient, available: Statement.Fragment) => sql`
  m.scope,m.id,m.kind,m.topic,m.content AS text,m.updated_at AS updatedAt,
  CASE WHEN m.thread_id IS NOT NULL THEN json_object('thread',m.thread_id,'sequence',m.sequence,'revision',m.revision) END AS source,
  (${available}) AS available`

const unlinked = (sql: SqlClient.SqlClient) => sql`m.thread_id IS NULL`

const sourceVisible = (sql: SqlClient.SqlClient) => sql`m.thread_id IS NULL OR EXISTS(
  SELECT 1 FROM threads t
  JOIN thread_events e ON e.thread_id=t.id AND e.sequence=m.sequence
  LEFT JOIN thread_history_revisions r ON r.thread_id=t.id
  WHERE t.id=m.thread_id AND t.archived_at IS NULL AND t.coordinator IS NULL
    AND COALESCE(t.project,t.cwd)=m.scope AND COALESCE(r.revision,0)=m.revision
)`

export const readMemory = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  project: MemoryScope,
) {
  const key = project ?? ''

  const [saved] = yield* decodePolicies(
    yield* sql`SELECT version,enabled,history,workers FROM memory_settings WHERE scope=${key}`,
  )

  if (!saved) {
    return { project, policy: privateMemory, version: 'initial', entries: [] }
  }

  const [linked] =
    yield* sql`SELECT 1 FROM memory_entries WHERE scope=${key} AND thread_id IS NOT NULL LIMIT 1`

  const notes = yield* decodeEntries(
    yield* sql`
    SELECT ${noteColumns(sql, linked ? sourceVisible(sql) : unlinked(sql))}
    FROM memory_entries m WHERE m.scope=${key}
    ORDER BY updated_at DESC,id`,
  )

  const { version, ...policy } = saved

  return { project, policy, version, entries: notes.map(({ scope: _scope, ...entry }) => entry) }
})

const StoredOwner = Schema.Struct({
  project: Schema.NonEmptyString,
  coordinator: ThreadId,
  ...StoredPolicy.fields,
})

const decodeOwner = Schema.decodeUnknownEffect(Schema.Array(StoredOwner))

const SnapshotOwner = Schema.Struct({
  ...StoredOwner.fields,
  worker: Schema.BooleanFromBit,
  notesAllowed: Schema.BooleanFromBit,
  observerVersion: Schema.NullOr(Schema.NonEmptyString),
  accessVersion: Schema.NonEmptyString,
  projectVersion: Schema.NonEmptyString,
})

const decodeSnapshotOwner = Schema.decodeUnknownEffect(Schema.Array(SnapshotOwner))

const decisionAccess = (owner: typeof SnapshotOwner.Type) => {
  const { observerVersion, project, projectVersion, accessVersion, coordinator } = owner

  if (!observerVersion) {
    return {}
  }

  return owner.worker
    ? { workerScope: JSON.stringify([coordinator, project, observerVersion, accessVersion]) }
    : { decisionAccess: { project, version: `${observerVersion}:${projectVersion}` } }
}

const callerScope = (sql: SqlClient.SqlClient, caller: ThreadId) => sql`
  SELECT COALESCE(t.project,t.cwd) AS project,c.id AS coordinator,
    COALESCE(m.enabled,1) AS enabled, COALESCE(m.history,'Private') AS history, COALESCE(m.workers,0) AS workers,
    ${workerRow(sql)} AS worker,
    COALESCE(${ordinaryRow(sql)} OR (m.enabled=1 AND m.workers=1),0) AS notesAllowed,
    CASE WHEN t.side_access IS NULL
      AND json_extract(s.value,'$.observer.enabled')=1 THEN json_extract(s.value,'$.version') END AS observerVersion,
    COALESCE(m.access_version,'initial') AS accessVersion, COALESCE(d.version,'initial') AS projectVersion
  FROM threads t JOIN threads c ON c.id=CASE WHEN ${workerRow(sql)} THEN t.coordinator ELSE t.id END
    AND (c.coordinator IS NULL OR c.id=t.id) AND c.archived_at IS NULL AND COALESCE(c.project,c.cwd)=COALESCE(t.project,t.cwd)
  LEFT JOIN projects p ON p.path=COALESCE(t.project,t.cwd)
  LEFT JOIN memory_settings m ON m.scope=COALESCE(t.project,t.cwd)
  LEFT JOIN workspace_settings s ON s.name='decision_observer'
  LEFT JOIN decision_projects d ON d.project=COALESCE(t.project,t.cwd)
  WHERE t.id=${caller} AND t.archived_at IS NULL AND p.removed_at IS NULL`

export const memoryOwner = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  caller: ThreadId,
) {
  const [owner] = yield* decodeOwner(
    yield* sql`
    SELECT project,coordinator,enabled,history,workers
    FROM (${callerScope(sql, caller)}) WHERE notesAllowed=1`,
  )

  return owner
})

const ownerNotes = (sql: SqlClient.SqlClient, caller: ThreadId, available: Statement.Fragment) =>
  sql<{ readonly id: string | null; readonly source: string | null }>`
    WITH owner AS (${callerScope(sql, caller)})
    SELECT owner.*, ${noteColumns(sql, available)}
    FROM owner
    LEFT JOIN memory_settings s ON owner.notesAllowed=1 AND owner.enabled=1 AND s.scope IN (owner.project,'') AND s.enabled=1
    LEFT JOIN memory_entries m ON m.scope=s.scope
    WHERE owner.notesAllowed=1 OR owner.observerVersion IS NOT NULL
    UNION ALL
    SELECT owner.*,owner.project AS scope,'decision-' || d.number AS id,'Decision' AS kind,
      'D' || d.number AS topic,
      d.choice || COALESCE(' Instead of: ' || d.instead, '') || COALESCE(' Why: ' || d.why, '') AS text,
      d.created_at AS updatedAt,NULL AS source,1 AS available
    FROM owner
    JOIN project_decisions d ON d.project=owner.project AND d.retired=0
    WHERE owner.enabled=1 AND owner.observerVersion IS NOT NULL
    ORDER BY updatedAt DESC,id`

const missingHistory = ({ reason }: SqlError) =>
  reason._tag === 'UnknownError' &&
  Predicate.hasProperty(reason.cause, 'message') &&
  (reason.cause.message === 'no such table: thread_events' ||
    reason.cause.message === 'no such table: thread_history_revisions')

export const visibleMemorySnapshot = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  caller: ThreadId,
) {
  const rows = yield* ownerNotes(sql, caller, sourceVisible(sql)).pipe(
    Effect.catchIf(missingHistory, () =>
      Effect.filterOrFail(ownerNotes(sql, caller, unlinked(sql)), (saved) =>
        saved.every(({ source }) => source === null),
      ),
    ),
  )

  const [owner] = yield* decodeSnapshotOwner(rows.slice(0, 1))

  if (!owner?.enabled) {
    return { value: undefined, cacheable: true }
  }

  const saved = yield* decodeEntries(rows.filter(({ id }) => id !== null))
  const notes = saved.filter(({ available }) => available)
  const local = notes.filter(({ scope }) => scope === owner.project)
  const overrides = new Set(local.map(({ topic }) => topicIdentity(topic)))

  const personal = notes.filter(
    ({ scope, topic }) => scope === '' && !overrides.has(topicIdentity(topic)),
  )

  return {
    value: {
      history: owner.notesAllowed ? owner.history : ('Private' as const),
      ...decisionAccess(owner),
      entries: [
        ...local.map((note) => ({ ...note, scope: 'project' as const })),
        ...personal.map((note) => ({ ...note, scope: 'personal' as const })),
      ],
    },
    cacheable: notes.length === saved.length,
  }
})

export const visibleMemory = (sql: SqlClient.SqlClient, caller: ThreadId) =>
  Effect.map(visibleMemorySnapshot(sql, caller), ({ value }) => value)
