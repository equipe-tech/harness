import { threadDatabaseReader, threadDatabaseWriter } from '@harness/agent-loop/thread-database'
import { ThreadGroup } from '@harness/contracts/coordination'
import type {
  CoordinationSettings,
  GroupThreads,
  SetCoordination,
} from '@harness/contracts/coordination'
import { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'
import { SqlClient } from 'effect/sql'

import {
  changePolicy,
  invalidCoordination as invalid,
  requireMembers,
} from './coordination-policy.ts'
import { memoryOwner } from './memory-views.ts'
import { storedProjects } from './saved-projects.ts'

const denied = () => new WorkspaceError({ reason: 'Unauthorized' })

const transaction =
  (layer: ReturnType<typeof threadDatabaseWriter>) =>
  <A, E>(operation: (sql: SqlClient.SqlClient) => Effect.Effect<A, E>) =>
    Effect.flatMap(SqlClient.SqlClient, (sql) => sql.withTransaction(operation(sql))).pipe(
      Effect.provide(layer),
      Effect.mapError((error) =>
        error instanceof WorkspaceError ? error : new WorkspaceError({ reason: 'Unavailable' }),
      ),
    )

const requireProject = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, project: string) {
  if (!(yield* storedProjects(sql).includes(project))) {
    return yield* new WorkspaceError({ reason: 'NotFound' })
  }
})

const decodeGroups = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      ...ThreadGroup.fields,
      threads: Schema.fromJsonString(Schema.Array(ThreadId)),
    }),
  ),
)

type Policy = { readonly enabled: number; readonly results: number; readonly manage: number }

const readGroups = (sql: SqlClient.SqlClient, project: string, group?: string) =>
  sql`
    SELECT json_extract(thread_group, '$.id') AS id, json_extract(thread_group, '$.name') AS name,
      json_group_array(threads.id ORDER BY threads.id) AS threads
    FROM threads WHERE thread_group IS NOT NULL AND coordinator IS NULL
      AND COALESCE(project, cwd) = ${project}
      AND ${group === undefined ? sql`1` : sql`json_extract(thread_group, '$.id') = ${group}`}
    GROUP BY thread_group ORDER BY name, thread_group
  `.pipe(Effect.flatMap(decodeGroups))

const settings = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, project: string) {
  const [policy] = yield* sql<Policy>`
    SELECT enabled, results, manage FROM coordination_settings WHERE project = ${project}
  `

  const recipients = yield* sql<{ readonly target: ThreadId }>`
    SELECT target FROM coordination_recipients WHERE project = ${project} ORDER BY target
  `

  const starts = yield* sql<CoordinationSettings['starts'][number]>`
    SELECT started_by AS source, target FROM coordination_starts
    WHERE project = ${project} AND granted = 1 ORDER BY started_by, target
  `

  const view: CoordinationSettings = {
    starts,
    project,
    enabled: policy?.enabled === 1,
    results: policy?.results === 1,
    manage: policy?.manage === 1,
    recipients: recipients.map(({ target }) => target),
    groups: yield* readGroups(sql, project),
  }

  return view
})

const validName = Schema.is(ThreadGroup.fields.name)

const groupName = (name?: string) => {
  const trimmed = name?.trim()

  return validName(trimmed) ? Effect.succeed(trimmed) : Effect.fail(invalid())
}

const newGroup = (name: string) => ({ id: crypto.randomUUID(), name })

const assignGroup = (
  sql: SqlClient.SqlClient,
  ids: ReadonlyArray<ThreadId>,
  group: typeof ThreadGroup.Type | null,
) => sql<{ readonly id: ThreadId; readonly groupId: string | null }>`
  UPDATE threads SET thread_group = ${group ? JSON.stringify(group) : null}
  WHERE id IN ${sql.in(ids)}
  RETURNING id, json_extract(thread_group, '$.id') AS groupId
`

const selectedThreads = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  { project, threads, action, expectedGroup }: typeof GroupThreads.Type,
) {
  const ids = [...new Set(threads)]

  if (!ids.length) {
    return yield* invalid()
  }

  yield* requireMembers(sql, project, ids)

  if (action === 'add') {
    if (expectedGroup === undefined) {
      return yield* invalid()
    }

    const stale = yield* sql`
      SELECT 1 FROM threads WHERE id IN ${sql.in(ids)}
        AND json_extract(thread_group, '$.id') IS NOT ${expectedGroup} LIMIT 1
    `

    if (stale.length) {
      return yield* invalid()
    }
  }

  return ids
})

const existingGroup = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  { project, group, action, name, threads }: typeof GroupThreads.Type,
) {
  const [found] = group ? yield* readGroups(sql, project, group) : []

  if (!found) {
    return yield* invalid()
  }

  if (action === 'ungroup') {
    const confirmed = new Set(threads)

    if (
      (name !== undefined && name !== found.name) ||
      confirmed.size !== found.threads.length ||
      !found.threads.every((id) => confirmed.has(id))
    ) {
      return yield* invalid()
    }
  }

  return found
})

const editGroup = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  input: typeof GroupThreads.Type,
) {
  const { action, name } = input

  if (action === 'create') {
    const threads = yield* selectedThreads(sql, input)

    return yield* assignGroup(sql, threads, newGroup(yield* groupName(name ?? 'New group')))
  }

  if (action === 'remove' && input.group === undefined) {
    return yield* assignGroup(sql, yield* selectedThreads(sql, input), null)
  }

  const group = yield* existingGroup(sql, input)

  switch (action) {
    case 'rename':
      return yield* assignGroup(sql, group.threads, { id: group.id, name: yield* groupName(name) })
    case 'ungroup':
      return yield* assignGroup(sql, group.threads, null)
    case 'add':
      return yield* assignGroup(sql, yield* selectedThreads(sql, input), {
        id: group.id,
        name: group.name,
      })
    case 'remove': {
      const threads = yield* selectedThreads(sql, input)
      const members = new Set(group.threads)

      if (!threads.every((id) => members.has(id))) {
        return yield* invalid()
      }

      return yield* assignGroup(sql, threads, null)
    }
  }
})

const authority = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, source: ThreadId) {
  const [policy] = yield* sql<Omit<Policy, 'enabled'> & { readonly project: string }>`
    SELECT p.project, p.results, p.manage FROM threads t
    JOIN coordination_settings p ON p.project = COALESCE(t.project, t.cwd)
    WHERE t.id = ${source} AND t.coordinator IS NULL AND t.archived_at IS NULL AND p.enabled = 1
      AND NOT EXISTS (SELECT 1 FROM projects WHERE path = p.project AND removed_at IS NOT NULL)
  `

  if (!policy) {
    return yield* denied()
  }

  return { project: policy.project, results: policy.results === 1, manage: policy.manage === 1 }
})

const permitted = (
  sql: SqlClient.SqlClient,
  project: string,
  source: ThreadId,
  target?: ThreadId,
) => sql<{ readonly id: ThreadId }>`
  SELECT t.id FROM threads t WHERE t.id <> ${source} AND t.coordinator IS NULL
    AND t.archived_at IS NULL AND COALESCE(t.project, t.cwd) = ${project}
    AND ${target === undefined ? sql`NOT EXISTS (SELECT 1 FROM thread_starts s WHERE s.id = t.id)` : sql`t.id = ${target}`}
    AND t.id IN (
      SELECT target FROM coordination_recipients WHERE project = ${project}
      UNION ALL
      SELECT target FROM coordination_starts
        WHERE project = ${project} AND started_by = ${source} AND granted = 1
    )
  ORDER BY t.id
`

export const recordStart = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  source: ThreadId,
  target: ThreadId,
) {
  const { project } = yield* authority(sql, source)

  const [recipient] = yield* sql<{ readonly thread_group: string | null }>`
    SELECT thread_group FROM threads WHERE id = ${target} AND id <> ${source}
      AND coordinator IS NULL AND archived_at IS NULL AND COALESCE(project, cwd) = ${project}
  `

  if (!recipient) {
    return yield* denied()
  }

  const inserted = yield* sql`
    INSERT INTO coordination_starts(target, project, started_by, granted)
    VALUES (${target}, ${project}, ${source}, 1)
    ON CONFLICT(target) DO NOTHING RETURNING target
  `

  if (!inserted.length) {
    const existing = yield* sql`SELECT 1 FROM coordination_starts WHERE target = ${target}
      AND project = ${project} AND started_by = ${source} AND granted = 1`

    if (!existing.length) {
      return yield* denied()
    }

    return
  }

  if (recipient.thread_group === null) {
    const [sender] = yield* sql<{
      readonly thread_group: string | null
      readonly title: string | null
    }>`
      SELECT thread_group, title FROM threads WHERE id = ${source}
    `

    if (sender?.thread_group) {
      yield* sql`UPDATE threads SET thread_group = ${sender.thread_group} WHERE id = ${target}`
    } else {
      const name = validName(sender?.title) ? sender.title : 'New group'

      yield* assignGroup(sql, [source, target], newGroup(name))
    }
  }
})

const directory = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, source: ThreadId) {
  const { project } = yield* authority(sql, source)
  const owner = yield* memoryOwner(sql, source)
  const shared = owner?.enabled && owner.history === 'All'
  const ids = permitted(sql, project, source)

  const rows = yield* sql<{
    readonly id: ThreadId
    readonly location: string
    readonly readSequence: number
    readonly title: string | null
    readonly pinnedAt: number | null
    readonly groupId: string | null
  }>`
    SELECT id, cwd AS location, read_sequence AS readSequence, pinned_at AS pinnedAt,
      ${shared ? sql`title` : sql`NULL`} AS title, json_extract(thread_group, '$.id') AS groupId
    FROM threads WHERE id IN (${ids}) ORDER BY id
  `

  const visible = new Set([source, ...rows.map(({ id }) => id)])
  const names = new Map<string, string>()

  if (shared && rows.some(({ groupId }) => groupId !== null)) {
    for (const group of yield* readGroups(sql, project)) {
      if (group.threads.every((id) => visible.has(id))) {
        names.set(group.id, group.name)
      }
    }
  }

  return rows.map(({ id, location, title, pinnedAt, groupId, readSequence }) => ({
    id,
    location,
    readSequence,
    pinned: pinnedAt !== null,
    ...(title && { title }),
    ...(groupId && { group: { id: groupId, name: names.get(groupId) } }),
  }))
})

const management = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, source: ThreadId) {
  const { project, manage } = yield* authority(sql, source)

  if (!manage) {
    return yield* denied()
  }

  const eligible = new Set((yield* permitted(sql, project, source)).map(({ id }) => id))

  return { project, eligible }
})

export const authorizeOrganization = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  source: ThreadId,
  target: ThreadId,
) {
  const { eligible } = yield* management(sql, source)

  if (!eligible.has(target)) {
    return yield* denied()
  }
})

const manageGroup = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  source: ThreadId,
  input: Omit<typeof GroupThreads.Type, 'project'>,
) {
  const { project, eligible } = yield* management(sql, source)
  const selected = new Set(input.threads)

  if (!selected.isSubsetOf(eligible)) {
    return yield* denied()
  }

  for (const group of yield* readGroups(sql, project)) {
    const affected = group.id === input.group || group.threads.some((id) => selected.has(id))

    if (affected && !group.threads.every((id) => eligible.has(id))) {
      return yield* denied()
    }
  }

  return yield* editGroup(sql, { ...input, project })
})

export const makeCoordination = (database: string) => {
  const read = transaction(threadDatabaseReader(database))
  const write = transaction(threadDatabaseWriter(database))

  const update = <A, E>(
    project: string,
    change: (sql: SqlClient.SqlClient) => Effect.Effect<A, E>,
  ) =>
    write((sql) =>
      Effect.gen(function* () {
        yield* requireProject(sql, project)

        yield* change(sql)

        return yield* settings(sql, project)
      }),
    )

  return {
    directory: (source: ThreadId) => read((sql) => directory(sql, source)),
    authorizeOrganization: (source: ThreadId, target: ThreadId) =>
      read((sql) => authorizeOrganization(sql, source, target)),
    manageGroup: (source: ThreadId, input: Omit<typeof GroupThreads.Type, 'project'>) =>
      write((sql) => manageGroup(sql, source, input)),
    get: (project: string) =>
      read((sql) => Effect.andThen(requireProject(sql, project), settings(sql, project))),
    set: (input: typeof SetCoordination.Type) =>
      update(input.project, (sql) => changePolicy(sql, input)),
    group: (input: typeof GroupThreads.Type) =>
      update(input.project, (sql) =>
        input.action === 'ungroup' && input.name === undefined
          ? Effect.fail(invalid())
          : editGroup(sql, input),
      ),
    started: (source: ThreadId, target: ThreadId) =>
      write((sql) => recordStart(sql, source, target)),
    access: (source: ThreadId, target?: ThreadId) =>
      read((sql) =>
        Effect.gen(function* () {
          const policy = yield* authority(sql, source)

          if (
            target !== undefined &&
            !(yield* permitted(sql, policy.project, source, target)).length
          ) {
            return yield* denied()
          }

          return policy
        }),
      ),
    eligible: (source: ThreadId): Effect.Effect<ReadonlyArray<ThreadId>, WorkspaceError> =>
      read((sql) =>
        Effect.gen(function* () {
          const { project } = yield* authority(sql, source)
          const rows = yield* permitted(sql, project, source)

          return rows.map(({ id }) => id)
        }),
      ),
  }
}
