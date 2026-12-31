import { MemoryError, memoryEntryLimit, privateMemory } from '@harness/contracts/memory'
import type {
  MemoryChange,
  MemoryPolicy,
  MemoryScope,
  MemoryUpdate,
  MemoryView,
  SourceQuery,
} from '@harness/contracts/memory'
import { Clock, Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

import { confirmEvidence, sourcePage } from './memory-evidence.ts'
import { readMemory, topicIdentity } from './memory-views.ts'
import type { storedProjects } from './saved-projects.ts'

const unavailable = (error: unknown) =>
  error instanceof MemoryError ? error : new MemoryError({ reason: 'Unavailable' })

const changed = () => new MemoryError({ reason: 'Changed' })

const invalid = () => new MemoryError({ reason: 'Invalid' })

type Save = Extract<MemoryChange, { _tag: 'Save' }>

const validateNote = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  { project, entries }: MemoryView,
  { id, note }: Save,
) {
  if (id && !entries.some((entry) => entry.id === id)) {
    return yield* changed()
  }

  if (!id && entries.length >= memoryEntryLimit) {
    return yield* new MemoryError({ reason: 'Limit' })
  }

  const identity = topicIdentity(note.topic)

  if (entries.some((entry) => entry.id !== id && topicIdentity(entry.topic) === identity)) {
    return yield* new MemoryError({ reason: 'Duplicate' })
  }

  if (note.source) {
    if (!project) {
      return yield* invalid()
    }

    yield* confirmEvidence(sql, project, note.source)
  } else if (note.kind === 'Decision') {
    return yield* new MemoryError({ reason: 'MissingSource' })
  }

  return identity
})

const saveNote = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  current: MemoryView,
  save: Save,
) {
  const { note, id } = save
  const { kind, topic, text, source } = note
  const identity = yield* validateNote(sql, current, save)
  const scope = current.project ?? ''
  const at = yield* Clock.currentTimeMillis
  const savedId = id ?? crypto.randomUUID()

  yield* sql`INSERT INTO memory_entries(scope,id,kind,topic,identity,content,updated_at,thread_id,sequence,revision)
    VALUES(${scope},${savedId},${kind},${topic},${identity},${text},${at},
      ${source?.thread ?? null},${source?.sequence ?? null},${source?.revision ?? null})
    ON CONFLICT(scope,id) DO UPDATE SET kind=excluded.kind,topic=excluded.topic,identity=excluded.identity,
      content=excluded.content,updated_at=excluded.updated_at,thread_id=excluded.thread_id,sequence=excluded.sequence,revision=excluded.revision`

  return savedId
})

const nextPolicy = (change: MemoryChange, current: MemoryPolicy) => {
  switch (change._tag) {
    case 'Configure':
      return change.policy
    case 'Clear':
      return { ...privateMemory, enabled: current.enabled }
    default:
      return current
  }
}

const workerAccessChanged = (before: MemoryPolicy, after: MemoryPolicy) =>
  before.enabled !== after.enabled ||
  before.workers !== after.workers ||
  (after.workers && before.history !== after.history)

const updateScope = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  current: MemoryView,
  change: MemoryChange,
) {
  const { project, version } = current
  const previous = current.policy
  const policy = nextPolicy(change, previous)
  const { enabled, history, workers } = policy

  if (!project && (history !== 'Private' || workers)) {
    return yield* invalid()
  }

  const revision = crypto.randomUUID()
  const accessVersion = workerAccessChanged(previous, policy) ? revision : null

  const rows =
    yield* sql`INSERT INTO memory_settings(scope,version,enabled,history,workers,access_version)
    VALUES(${project ?? ''},${revision},${Number(enabled)},${history},${Number(workers)},COALESCE(${accessVersion},'initial'))
    ON CONFLICT(scope) DO UPDATE SET version=excluded.version,enabled=excluded.enabled,history=excluded.history,
      workers=excluded.workers,access_version=COALESCE(${accessVersion},memory_settings.access_version)
    WHERE memory_settings.version=${version} RETURNING version`

  if (rows.length === 0) {
    return yield* changed()
  }

  if (project && enabled && !previous.enabled) {
    const since = yield* Clock.currentTimeMillis

    yield* sql`INSERT INTO decision_projects(project, version, since)
      VALUES (${project},${crypto.randomUUID()},${since})
      ON CONFLICT(project) DO UPDATE SET version=excluded.version, since=excluded.since`
  }
})

const applyChange = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  current: MemoryView,
  change: MemoryChange,
) {
  const scope = current.project ?? ''

  yield* updateScope(sql, current, change)

  switch (change._tag) {
    case 'Configure':
      return
    case 'Save':
      return yield* saveNote(sql, current, change)
    case 'Forget': {
      const removed =
        yield* sql`DELETE FROM memory_entries WHERE scope=${scope} AND id=${change.id} RETURNING id`

      if (!removed.length) {
        return yield* changed()
      }

      break
    }
    case 'Clear': {
      yield* sql`DELETE FROM memory_entries WHERE scope=${scope}`

      break
    }
  }
})

export const storedMemory = (
  sql: SqlClient.SqlClient,
  listed: ReturnType<typeof storedProjects>['includes'],
) => {
  const read = Effect.fnUntraced(function* (project: MemoryScope) {
    if (project !== null && (!project || !(yield* listed(project)))) {
      return yield* new MemoryError({ reason: 'Unavailable' })
    }

    return yield* readMemory(sql, project)
  })

  const apply = Effect.fnUntraced(function* (update: MemoryUpdate) {
    const { project, change, version } = update
    const current = yield* read(project)

    if (current.version !== version) {
      return yield* changed()
    }

    const savedId = yield* applyChange(sql, current, change)

    return { ...(yield* readMemory(sql, project)), savedId: savedId ?? null }
  })

  const transaction = <A, E>(program: Effect.Effect<A, E>) =>
    sql.withTransaction(program).pipe(Effect.mapError(unavailable))

  return {
    read: (project: MemoryScope) => transaction(read(project)),
    update: (update: MemoryUpdate) => transaction(apply(update)),
    evidence: (query: SourceQuery) => transaction(sourcePage(sql, query)),
  }
}
