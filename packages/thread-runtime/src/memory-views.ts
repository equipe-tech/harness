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

export const readMemory = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  project: MemoryScope,
  includePersonal = false,
) {
  const scopes = includePersonal && project ? ['', project] : [project ?? '']

  const policies = yield* decodePolicies(
    yield* sql`SELECT scope,version,enabled,history,workers FROM memory_settings WHERE scope IN ${sql.in(scopes)}`,
  )

  if (!policies.length) {
    return { local: view(project, [], []), personal: view(null, [], []) }
  }

  const [linked] =
    yield* sql`SELECT 1 FROM memory_entries WHERE scope IN ${sql.in(scopes)} AND thread_id IS NOT NULL LIMIT 1`

  const active = linked
    ? sql`m.thread_id IS NULL OR EXISTS(
    SELECT 1 FROM threads t
    JOIN thread_events e ON e.thread_id=t.id AND e.sequence=m.sequence
    LEFT JOIN thread_history_revisions r ON r.thread_id=t.id
    WHERE t.id=m.thread_id AND t.archived_at IS NULL AND t.coordinator IS NULL
      AND COALESCE(t.project,t.cwd)=m.scope AND COALESCE(r.revision,0)=m.revision
  )`
    : sql`m.thread_id IS NULL`

  const entries = yield* decodeEntries(
    yield* sql`
    SELECT m.scope,m.id,m.kind,m.topic,m.content AS text,m.updated_at AS updatedAt,
      CASE WHEN m.thread_id IS NOT NULL THEN json_object('thread',m.thread_id,'sequence',m.sequence,'revision',m.revision) END AS source,
      (${active}) AS available
    FROM memory_entries m WHERE m.scope IN ${sql.in(scopes)}
    ORDER BY updated_at DESC,id`,
  )

  return { local: view(project, policies, entries), personal: view(null, policies, entries) }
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

export const memoryOwner = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  caller: ThreadId,
) {
  const [owner] = yield* decodeOwner(
    yield* sql`
    SELECT COALESCE(t.project,t.cwd) AS project,c.id AS coordinator,
      COALESCE(m.enabled,1) AS enabled, COALESCE(m.history,'Private') AS history, COALESCE(m.workers,0) AS workers
    FROM threads t JOIN threads c ON c.id=COALESCE(t.coordinator,t.id)
      AND c.coordinator IS NULL AND c.archived_at IS NULL AND COALESCE(c.project,c.cwd)=COALESCE(t.project,t.cwd)
    LEFT JOIN projects p ON p.path=COALESCE(t.project,t.cwd)
    LEFT JOIN memory_settings m ON m.scope=COALESCE(t.project,t.cwd)
    WHERE t.id=${caller} AND t.archived_at IS NULL AND p.removed_at IS NULL
      AND (t.coordinator IS NULL OR (m.enabled=1 AND m.workers=1))`,
  )

  return owner
})

const active = (memory: MemoryView) =>
  memory.policy.enabled ? memory.entries.filter(({ available }) => available) : []

export const visibleMemory = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  caller: ThreadId,
) {
  const owner = yield* memoryOwner(sql, caller)

  if (!owner?.enabled) {
    return undefined
  }

  const { personal, local } = yield* readMemory(sql, owner.project, true)
  const notes = active(local)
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
