import type { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

import { requireUnprotectedGroup } from './board-admission.ts'

export const invalidMembers = () => new WorkspaceError({ reason: 'InvalidSettings' })

export const requireMembers = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  project: string,
  ids: ReadonlyArray<ThreadId>,
) {
  const members = yield* sql<{ readonly id: ThreadId; readonly groupId: string | null }>`
    SELECT id, json_extract(thread_group, '$.id') AS groupId
    FROM threads WHERE id IN ${sql.in(ids)} AND coordinator IS NULL
      AND COALESCE(project, cwd) = ${project} AND archived_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM thread_starts s WHERE s.id = threads.id)
  `

  if (members.length !== ids.length) {
    return yield* invalidMembers()
  }

  return members
})

export const joiningThreads = (
  sql: SqlClient.SqlClient,
  threads: ReadonlyArray<ThreadId>,
  group: string,
) =>
  sql<{ readonly id: ThreadId }>`
    SELECT id FROM threads WHERE id IN ${sql.in(threads)}
      AND (thread_group IS NULL OR json_extract(thread_group, '$.id') <> ${group})
  `.pipe(Effect.map((rows) => rows.map(({ id }) => id)))

export const confirmsGroups = (
  members: ReadonlyArray<{ readonly id: ThreadId; readonly groupId: string | null }>,
  expected: ReadonlyArray<{ readonly thread: ThreadId; readonly group: string | null }>,
) => {
  const groups = new Map(expected.map(({ thread, group }) => [thread, group]))

  return (
    members.length === expected.length &&
    members.every(({ id, groupId }) => groups.get(id) === groupId)
  )
}

export const confirmsMembers = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  project: string,
  group: string,
  members: ReadonlyArray<ThreadId>,
  threads: ReadonlyArray<ThreadId>,
) {
  const confirmed = new Set(threads)

  if (!members.every((id) => confirmed.has(id))) {
    return false
  }

  const unplaced = [...confirmed.difference(new Set(members))]

  if (unplaced.length === 0) {
    return true
  }

  const reserved = yield* sql`
    SELECT id FROM thread_starts s WHERE id IN ${sql.in(unplaced)}
      AND json_extract(request, '$.project') = ${project}
      AND json_extract(request, '$.group') = ${group}
      AND NOT EXISTS (SELECT 1 FROM threads t WHERE t.id = s.id)
  `

  return reserved.length === unplaced.length
})

export const placementGroup = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  project: string,
  group: string,
  member?: ThreadId,
) {
  const [row] = yield* sql<{ readonly thread_group: string }>`
    WITH members AS (
      SELECT id, thread_group FROM threads
      WHERE coordinator IS NULL AND archived_at IS NULL AND COALESCE(project, cwd) = ${project}
        AND json_extract(thread_group, '$.id') = ${group}
    )
    SELECT thread_group FROM members
    WHERE NOT EXISTS (SELECT 1 FROM thread_starts s WHERE s.id = members.id)
      AND ${member === undefined ? sql`1` : sql`EXISTS (SELECT 1 FROM members WHERE id = ${member})`}
      AND NOT EXISTS (SELECT 1 FROM projects WHERE path = ${project} AND removed_at IS NOT NULL)
    LIMIT 1
  `

  if (!row) {
    return yield* invalidMembers()
  }

  if (member === undefined) {
    yield* requireUnprotectedGroup(sql, { project, group })
  }

  return row.thread_group
})
