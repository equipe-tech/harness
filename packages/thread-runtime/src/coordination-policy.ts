import type { SetCoordination } from '@harness/contracts/coordination'
import type { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

export const invalidCoordination = () => new WorkspaceError({ reason: 'InvalidSettings' })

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
    return yield* invalidCoordination()
  }

  return members
})

const requireEnabled = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, project: string) {
  const enabled =
    yield* sql`SELECT 1 FROM coordination_settings WHERE project = ${project} AND enabled = 1`

  if (!enabled.length) {
    return yield* invalidCoordination()
  }
})

type Change = (typeof SetCoordination.Type)['change']

const setGrant = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  project: string,
  { field, checked }: Extract<Change, { _tag: 'Grant' }>,
) {
  if (field === 'enabled') {
    yield* sql`
      INSERT INTO coordination_settings(project, enabled, results, manage)
      VALUES (${project}, ${Number(checked)}, 0, 0)
      ON CONFLICT(project) DO UPDATE SET enabled = excluded.enabled
    `

    if (!checked) {
      yield* sql`UPDATE coordination_starts SET granted = 0 WHERE project = ${project}`
    }

    return
  }

  if (checked) {
    yield* requireEnabled(sql, project)
  }

  yield* sql`UPDATE coordination_settings SET ${sql(field)} = ${Number(checked)} WHERE project = ${project}`
})

const setRecipient = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  project: string,
  { thread, checked }: Extract<Change, { _tag: 'Recipient' }>,
) {
  if (checked) {
    yield* requireEnabled(sql, project)

    yield* requireMembers(sql, project, [thread])

    yield* sql`INSERT INTO coordination_recipients (project, target) VALUES (${project}, ${thread})
      ON CONFLICT DO NOTHING`

    return
  }

  const removed = yield* sql`DELETE FROM coordination_recipients
    WHERE project = ${project} AND target = ${thread} RETURNING target`

  if (removed.length) {
    yield* sql`UPDATE coordination_starts SET granted = 0 WHERE project = ${project} AND target = ${thread}`
  }
})

export const changePolicy = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  { project, change }: typeof SetCoordination.Type,
) {
  switch (change._tag) {
    case 'Grant':
      yield* setGrant(sql, project, change)

      break
    case 'Recipient':
      yield* setRecipient(sql, project, change)

      break
    case 'RevokeStart':
      yield* sql`UPDATE coordination_starts SET granted = 0
        WHERE project = ${project} AND started_by = ${change.source} AND target = ${change.target}`

      break
  }
})
