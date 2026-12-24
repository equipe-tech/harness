import { ThreadId } from '@harness/contracts/ids'
import { MemoryEntry, MemoryPolicy, MemorySource, privateMemory } from '@harness/contracts/memory'
import type { MemoryScope, MemoryView } from '@harness/contracts/memory'
import { Effect, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'

const StoredPolicy = Schema.Struct({
  ...MemoryPolicy.fields,
  enabled: Schema.BooleanFromBit,
  workers: Schema.BooleanFromBit,
})

const decodePolicies = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      scope: Schema.String,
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

const view = (
  project: MemoryScope,
  policies: Effect.Success<ReturnType<typeof decodePolicies>>,
  notes: Effect.Success<ReturnType<typeof decodeEntries>>,
): MemoryView => {
  const key = project ?? ''
  const saved = policies.find(({ scope }) => scope === key)
  const entries = notes.flatMap(({ scope, ...entry }) => (scope === key ? [entry] : []))

  if (!saved) {
    return { project, policy: privateMemory, version: 'initial', entries: [] }
  }

  const { scope: _scope, version, ...policy } = saved

  return { project, policy, version, entries }
}

const linkedSource = `m.thread_id IS NULL OR EXISTS(
    SELECT 1 FROM threads t
    JOIN thread_events e ON e.thread_id=t.id AND e.sequence=m.sequence
    LEFT JOIN thread_history_revisions r ON r.thread_id=t.id
    WHERE t.id=m.thread_id AND t.archived_at IS NULL AND t.coordinator IS NULL
      AND COALESCE(t.project,t.cwd)=m.scope AND COALESCE(r.revision,0)=m.revision
  )`

const entryColumns = (
  linked: boolean,
) => `m.scope,m.id,m.kind,m.topic,m.content AS text,m.updated_at AS updatedAt,
      CASE WHEN m.thread_id IS NOT NULL THEN json_object('thread',m.thread_id,'sequence',m.sequence,'revision',m.revision) END AS source,
      (${linked ? linkedSource : 'm.thread_id IS NULL'}) AS available`

export const readMemory = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  project: MemoryScope,
) {
  const scope = project ?? ''

  const policies = yield* decodePolicies(
    yield* sql`SELECT scope,version,enabled,history,workers FROM memory_settings WHERE scope=${scope}`,
  )

  if (!policies.length) {
    return view(project, [], [])
  }

  const [linked] =
    yield* sql`SELECT 1 FROM memory_entries WHERE scope=${scope} AND thread_id IS NOT NULL LIMIT 1`

  const entries = yield* decodeEntries(
    yield* sql`SELECT ${sql.literal(entryColumns(linked !== undefined))}
    FROM memory_entries m WHERE m.scope=${scope} ORDER BY m.updated_at DESC,m.id`,
  )

  return view(project, policies, entries)
})

const decodeOwner = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      project: Schema.NonEmptyString,
      coordinator: ThreadId,
      ...StoredPolicy.fields,
    }),
  ),
)

const ownerSql = `
    SELECT COALESCE(t.project,t.cwd) AS project,c.id AS coordinator,
      COALESCE(m.enabled,1) AS enabled, COALESCE(m.history,'Private') AS history, COALESCE(m.workers,0) AS workers,
      m.version AS projectVersion
    FROM threads t JOIN threads c ON c.id=COALESCE(t.coordinator,t.id)
      AND c.coordinator IS NULL AND c.archived_at IS NULL AND COALESCE(c.project,c.cwd)=COALESCE(t.project,t.cwd)
    LEFT JOIN projects p ON p.path=COALESCE(t.project,t.cwd)
    LEFT JOIN memory_settings m ON m.scope=COALESCE(t.project,t.cwd)
    WHERE t.id=? AND t.archived_at IS NULL AND p.removed_at IS NULL
      AND (t.coordinator IS NULL OR (m.enabled=1 AND m.workers=1))`

export const memoryOwner = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  caller: ThreadId,
) {
  const [owner] = yield* decodeOwner(yield* sql.unsafe(ownerSql, [caller]))

  return owner
})

type VisibilityRow = {
  readonly projectVersion: string | null
  readonly personalVersion: string | null
  readonly personalEnabled: number | null
  readonly personalHistory: string | null
  readonly personalWorkers: number | null
  readonly scope: string | null
  readonly source: string | null
}

const visibilitySql = (linked: boolean) => {
  const withEntries =
    'o.enabled=1 AND (o.projectVersion IS NOT NULL OR o.personalVersion IS NOT NULL)'

  return `WITH owner AS MATERIALIZED (
      SELECT t.*,g.version AS personalVersion,g.enabled AS personalEnabled,
        g.history AS personalHistory,g.workers AS personalWorkers
      FROM (${ownerSql}) t LEFT JOIN memory_settings g ON g.scope=''
    )
    SELECT o.*, ${entryColumns(linked)}
    FROM owner o LEFT JOIN memory_entries m ON m.scope IN ('',o.project)
    WHERE ${withEntries}
    UNION ALL
    SELECT o.*,NULL AS scope,NULL AS id,NULL AS kind,NULL AS topic,NULL AS text,
      NULL AS updatedAt,NULL AS source,1 AS available
    FROM owner o WHERE NOT (${withEntries})
    ORDER BY updatedAt DESC,id`
}

const visibleSql = visibilitySql(false)
const linkedVisibleSql = visibilitySql(true)

const visibilitySnapshot = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  caller: ThreadId,
) {
  const rows = yield* sql.unsafe<VisibilityRow>(visibleSql, [caller])

  return rows.some(({ source }) => source !== null)
    ? yield* sql.unsafe<VisibilityRow>(linkedVisibleSql, [caller])
    : rows
})

const active = (memory: MemoryView) =>
  memory.policy.enabled ? memory.entries.filter(({ available }) => available) : []

export const visibleMemory = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  caller: ThreadId,
) {
  const rows = yield* visibilitySnapshot(sql, caller)
  const [row] = rows
  const [owner] = yield* decodeOwner(rows.slice(0, 1))

  if (!row || !owner?.enabled) {
    return undefined
  }

  const policies = yield* decodePolicies(
    [
      { ...row, scope: owner.project, version: row.projectVersion },
      {
        scope: '',
        version: row.personalVersion,
        enabled: row.personalEnabled,
        history: row.personalHistory,
        workers: row.personalWorkers,
      },
    ].filter(({ version }) => version !== null),
  )

  const entries = yield* decodeEntries(rows.filter(({ scope }) => scope !== null))
  const personal = view(null, policies, entries)
  const notes = active(view(owner.project, policies, entries))
  const overrides = new Set(notes.map(({ topic }) => topicIdentity(topic)))

  return {
    history: owner.history,
    entries: [
      ...notes.map((note) => ({ ...note, scope: 'project' as const })),
      ...active(personal)
        .filter(({ topic }) => !overrides.has(topicIdentity(topic)))
        .map((note) => ({ ...note, scope: 'personal' as const })),
    ],
  }
})
