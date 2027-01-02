import {
  coordinationAccessSql,
  coordinationBindings,
} from '@harness/agent-loop/coordination-append'
import { threadDatabaseReader, threadDatabaseWriter } from '@harness/agent-loop/thread-database'
import { groupLook, ThreadGroup } from '@harness/contracts/coordination'
import type { GroupThreads, ProjectGroups } from '@harness/contracts/coordination'
import type { ThreadId } from '@harness/contracts/ids'
import type { PlaceThreads } from '@harness/contracts/thread-placement'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { CreateThread } from '@harness/contracts/workspace-rpc'
import { Data, Effect, Equal, Option, Predicate, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import type { SqlError } from 'effect/sql/SqlError'

import { findAgentStart, savedPlacement } from './agent-starts.ts'
import { admitReaders, requireUnprotectedGroup } from './board-admission.ts'
import { directoryRows } from './coordination-directory.ts'
import {
  confirmsGroups,
  confirmsMembers,
  invalidMembers as invalid,
  joiningThreads,
  placementGroup,
  requireMembers,
} from './group-members.ts'
import { endRooms, groupsOf } from './room-logs.ts'
import { storedProjects } from './saved-projects.ts'
import { assignGroup, groupMetadata, healGroups, readGroups } from './thread-groups.ts'
import { placeThreads } from './thread-placements.ts'

const denied = () => new WorkspaceError({ reason: 'Unauthorized' })

class RoomLogKept extends Data.TaggedError('RoomLogKept') {}

type AgentGroupEdit = Omit<typeof GroupThreads.Type, 'project' | 'deletesRooms' | 'confirmsTeam'>

const transaction =
  (layer: ReturnType<typeof threadDatabaseWriter>) =>
  <A, E>(operation: (sql: SqlClient.SqlClient) => Effect.Effect<A, E>) =>
    Effect.flatMap(SqlClient.SqlClient, (sql) => sql.withTransaction(operation(sql))).pipe(
      Effect.provide(layer),
      Effect.mapError((error) =>
        Predicate.isTagged(error, 'WorkspaceError') ||
        Predicate.isTagged(error, 'RoomError') ||
        Predicate.isTagged(error, 'RoomLogKept')
          ? error
          : new WorkspaceError({ reason: 'Unavailable' }),
      ),
    )

const requireProject = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, project: string) {
  if (!(yield* storedProjects(sql).includes(project))) {
    return yield* new WorkspaceError({ reason: 'NotFound' })
  }
})

const projectGroups = (sql: SqlClient.SqlClient, project: string) =>
  readGroups(sql, project).pipe(
    Effect.map((groups): ProjectGroups => ({
      project,
      groups: groups.map(({ metadata, threads }) => ({ ...metadata, threads })),
    })),
  )

const validName = Schema.is(ThreadGroup.fields.name)

const groupName = (name?: string) => {
  const trimmed = name?.trim()

  return validName(trimmed) ? Effect.succeed(trimmed) : Effect.fail(invalid())
}

const requestedLook = ({ icon, look }: typeof GroupThreads.Type) => {
  if (look !== undefined || icon === undefined) {
    return look
  }

  return icon && { glyph: icon }
}

const observesIcon = (
  current: typeof ThreadGroup.Type,
  icon: typeof ThreadGroup.Type.icon | null,
) => current.look === undefined && icon === (current.icon ?? null)

const renamedGroup = (current: typeof ThreadGroup.Type, input: typeof GroupThreads.Type) => {
  const { name, expectedIcon, expectedLook } = input
  const saved = groupLook(current)
  const look = requestedLook(input)

  if (
    (expectedIcon !== undefined && !observesIcon(current, expectedIcon)) ||
    (expectedLook !== undefined && !Equal.equals(expectedLook, saved))
  ) {
    return Effect.fail(invalid())
  }

  const title = name === undefined && look !== undefined ? current.name : name

  return Effect.map(groupName(title), (validated) =>
    groupMetadata(validated, look === undefined ? saved : look, current.id),
  )
}

const matchesMemberships = (
  members: Effect.Success<ReturnType<typeof requireMembers>>,
  { action, expectedGroup, expectedMemberships }: typeof GroupThreads.Type,
) => {
  if (expectedGroup !== undefined && members.some(({ groupId }) => groupId !== expectedGroup)) {
    return false
  }

  if (expectedMemberships === undefined) {
    return action !== 'add' || expectedGroup !== undefined
  }

  return confirmsGroups(members, expectedMemberships)
}

const selectedThreads = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  input: typeof GroupThreads.Type,
) {
  const { project, threads = [], expectedMemberships } = input
  const ids = expectedMemberships === undefined ? [...new Set(threads)] : threads

  if (!ids.length) {
    return yield* invalid()
  }

  const members = yield* requireMembers(sql, project, ids)

  if (!matchesMemberships(members, input)) {
    return yield* invalid()
  }

  return ids
})

export const existingGroup = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  { project, group, action, name, expectedName, threads = [] }: typeof GroupThreads.Type,
) {
  const [found] = group ? yield* readGroups(sql, project, group) : []

  if (!found || (expectedName !== undefined && expectedName !== found.metadata.name)) {
    return yield* invalid()
  }

  if (action === 'ungroup') {
    if (
      (name !== undefined && name !== found.metadata.name) ||
      !(yield* confirmsMembers(sql, project, found.metadata.id, found.threads, threads))
    ) {
      return yield* invalid()
    }
  }

  return found
})

const groupChange = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  input: typeof GroupThreads.Type,
) {
  const { action, name } = input

  yield* healGroups(sql, input.project)

  if (action === 'create') {
    const threads = yield* selectedThreads(sql, input)
    const title = yield* groupName(name ?? 'New group')

    return { threads, next: groupMetadata(title, requestedLook(input)) }
  }

  if (action === 'remove' && input.group === undefined) {
    return { threads: yield* selectedThreads(sql, input), next: null }
  }

  const { metadata, threads: current } = yield* existingGroup(sql, input)

  switch (action) {
    case 'rename':
      return { threads: current, next: yield* renamedGroup(metadata, input) }
    case 'ungroup':
      return { threads: current, next: null }
    case 'add':
      return { threads: yield* selectedThreads(sql, input), next: metadata }
    case 'remove': {
      const threads = yield* selectedThreads(sql, input)
      const members = new Set(current)

      if (!threads.every((id) => members.has(id))) {
        return yield* invalid()
      }

      return { threads, next: null }
    }
  }
})

const editGroup = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  input: typeof GroupThreads.Type,
) {
  const { threads, next } = yield* groupChange(sql, input)
  const previous = input.action === 'rename' ? [] : yield* groupsOf(sql, threads)
  const affected = yield* assignGroup(sql, threads, next)

  return { previous, affected }
})

const access = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  source: ThreadId,
  target?: ThreadId,
) {
  const allowed = yield* sql.unsafe(
    coordinationAccessSql,
    coordinationBindings({ coordination: { source, target } }),
  )

  const [sender] = yield* sql<{ readonly project: string }>`
    SELECT COALESCE(project, cwd) AS project FROM threads WHERE id = ${source}
  `

  if (!allowed.length || !sender) {
    return yield* denied()
  }

  return sender
})

const peers = (sql: SqlClient.SqlClient, project: string, source: ThreadId) => sql`
  SELECT t.id FROM threads t WHERE t.id <> ${source} AND t.coordinator IS NULL
    AND t.archived_at IS NULL AND COALESCE(t.project, t.cwd) = ${project}
    AND NOT EXISTS (SELECT 1 FROM thread_starts s WHERE s.id = t.id)
`

export const createTeamGroup = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  source: ThreadId,
) {
  const { project } = yield* access(sql, source)

  const [thread] = yield* sql<{ readonly title: string | null }>`
    SELECT title FROM threads WHERE id = ${source} AND thread_group IS NULL
      AND NOT EXISTS (SELECT 1 FROM thread_starts WHERE id = ${source})
  `

  if (!thread) {
    return yield* denied()
  }

  const group = groupMetadata(validName(thread.title) ? thread.title : 'New group')

  yield* assignGroup(sql, [source], group)

  return { project, group: group.id }
})

export const recordStart = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  source: ThreadId,
  target: ThreadId,
) {
  const { project } = yield* access(sql, source, target)

  const [recipient] = yield* sql<{ readonly thread_group: string | null }>`
    SELECT thread_group FROM threads WHERE id = ${target}
  `

  const inserted = yield* sql`
    INSERT INTO coordination_starts(target, project, started_by, granted)
    VALUES (${target}, ${project}, ${source}, 1)
    ON CONFLICT(target) DO NOTHING RETURNING target
  `

  if (!inserted.length) {
    const existing = yield* sql`SELECT 1 FROM coordination_starts WHERE target = ${target}
      AND project = ${project} AND started_by = ${source}`

    if (!existing.length) {
      return yield* denied()
    }

    return
  }

  if (recipient?.thread_group === null) {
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

      yield* assignGroup(sql, [source, target], groupMetadata(name))
    }
  }
})

const directory = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, source: ThreadId) {
  const { project } = yield* access(sql, source)
  const rows = yield* directoryRows(sql, peers(sql, project, source))

  const groups = new Map(
    (yield* readGroups(sql, project)).map(({ metadata }) => [metadata.id, metadata]),
  )

  return rows.map(
    ({ id, location, title, pinnedAt, groupId, readSequence, readOnly, lifecycle, sequence }) => ({
      id,
      location,
      readSequence,
      readOnly,
      pinned: pinnedAt !== null,
      ...(title && { title }),
      ...(groupId && { group: { id: groupId, ...groups.get(groupId) } }),
      observed: {
        lifecycle: lifecycle?.state ?? 'Active',
        revision: lifecycle?.revision ?? null,
        sequence,
      },
    }),
  )
})

export const authorizeOrganization = (
  sql: SqlClient.SqlClient,
  source: ThreadId,
  target: ThreadId,
) => Effect.asVoid(access(sql, source, target))

export type RecipientState = 'open' | 'archived' | 'unavailable'

const recipientState = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  source: ThreadId,
  target: ThreadId,
): Effect.fn.Return<RecipientState, WorkspaceError | SqlError> {
  const { project } = yield* access(sql, source)

  const [recipient] = yield* sql<{ readonly archived: number }>`
    SELECT archived_at IS NOT NULL AS archived FROM threads t
    WHERE id = ${target} AND id <> ${source} AND coordinator IS NULL AND read_only = 0
      AND COALESCE(project, cwd) = ${project}
      AND NOT EXISTS (SELECT 1 FROM thread_starts s WHERE s.id = t.id)
  `

  if (!recipient) {
    return 'unavailable'
  }

  return recipient.archived ? 'archived' : 'open'
})

const manageGroup = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  source: ThreadId,
  input: AgentGroupEdit,
) {
  const { project } = yield* access(sql, source)

  if ((input.action === 'rename' || input.action === 'ungroup') && input.group !== undefined) {
    for (const { threads } of yield* readGroups(sql, project, input.group)) {
      yield* requireMembers(sql, project, threads)
    }
  }

  const { previous, affected } = yield* editGroup(sql, { ...input, project })

  yield* endRooms(sql, project, previous).pipe(
    Effect.catchTag(['WorkspaceError', 'RoomError'], () => Effect.fail(new RoomLogKept())),
  )

  return affected
})

export { confirmedTeam, installBoardReservations } from './board-admission.ts'

export const changeThreadGroup = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  input: typeof GroupThreads.Type,
) {
  const { project, group, action, name, threads = [], confirmsTeam, deletesRooms } = input

  yield* requireProject(sql, project)

  if (action === 'ungroup' && name === undefined) {
    return yield* invalid()
  }

  if (action === 'ungroup' && group !== undefined) {
    yield* requireUnprotectedGroup(sql, { project, group })
  }

  const edit = editGroup(sql, input)

  const { previous } =
    action === 'add' && group !== undefined
      ? yield* admitReaders(
          sql,
          { project, group },
          yield* joiningThreads(sql, threads, group),
          confirmsTeam,
          edit,
        )
      : yield* edit

  yield* endRooms(sql, project, previous, deletesRooms)

  return yield* projectGroups(sql, project)
})

export const makeCoordination = (database: string) => {
  const read = transaction(threadDatabaseReader(database))
  const write = transaction(threadDatabaseWriter(database))

  return {
    directory: (source: ThreadId) => read((sql) => directory(sql, source)),
    manageGroup: (source: ThreadId, input: AgentGroupEdit) =>
      write((sql) => manageGroup(sql, source, input)),
    get: (project: string) =>
      read((sql) => Effect.andThen(requireProject(sql, project), projectGroups(sql, project))),
    group: (input: typeof GroupThreads.Type) => write((sql) => changeThreadGroup(sql, input)),
    place: (input: typeof PlaceThreads.Type) =>
      write((sql) => Effect.andThen(requireProject(sql, input.project), placeThreads(sql, input))),
    started: (source: ThreadId, target: ThreadId) =>
      write((sql) => recordStart(sql, source, target)),
    recipient: (source: ThreadId, target: ThreadId) =>
      read((sql) => recipientState(sql, source, target)),
    access: (source: ThreadId, target?: ThreadId) => read((sql) => access(sql, source, target)),
    checkStartAudience: (
      source: ThreadId,
      target: ThreadId,
      { inputId, project, group }: CreateThread,
    ) =>
      read((sql) =>
        Effect.gen(function* () {
          const prior = yield* findAgentStart(sql)({ id: target, origin: inputId })

          const saved = Option.exists(prior, (start) =>
            savedPlacement(start, source, target, inputId),
          )

          yield* access(sql, source, saved ? target : undefined)

          if (!saved) {
            yield* requireUnprotectedGroup(
              sql,
              group === undefined ? { thread: source } : { project, group },
              'Unauthorized',
            )
          }

          return saved
        }),
      ),
    checkGroup: (project: string, group: string) =>
      read((sql) => Effect.asVoid(placementGroup(sql, project, group))),
  }
}
