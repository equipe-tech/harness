import { ThreadGroup, ThreadGroupIcon } from '@harness/contracts/coordination'
import { ThreadId } from '@harness/contracts/ids'
import { Effect, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'

const decodeGroups = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      id: ThreadGroup.fields.id,
      name: ThreadGroup.fields.name,
      icon: Schema.NullOr(ThreadGroupIcon),
      threads: Schema.fromJsonString(Schema.Array(ThreadId)),
    }),
  ),
)

export const groupMetadata = (name: string, icon?: ThreadGroupIcon | null, id?: string) => ({
  id: id ?? crypto.randomUUID(),
  name,
  ...(icon && { icon }),
})

export const readGroups = (sql: SqlClient.SqlClient, project: string, group?: string) =>
  sql`
    SELECT json_extract(thread_group, '$.id') AS id,
      substr(MIN((json_extract(thread_group, '$.icon') IS NOT NULL)
        || json_extract(thread_group, '$.name')), 2) AS name,
      MAX(json_extract(thread_group, '$.icon')) AS icon,
      json_group_array(threads.id ORDER BY threads.id) AS threads
    FROM threads WHERE thread_group IS NOT NULL AND coordinator IS NULL
      AND COALESCE(project, cwd) = ${project}
      AND ${group === undefined ? sql`1` : sql`json_extract(thread_group, '$.id') = ${group}`}
    GROUP BY 1 ORDER BY 2, 1
  `.pipe(
    Effect.flatMap(decodeGroups),
    Effect.map((groups) =>
      groups.map(({ id, name, icon, threads }) => ({
        metadata: groupMetadata(name, icon, id),
        threads,
      })),
    ),
  )

export const assignGroup = (
  sql: SqlClient.SqlClient,
  ids: ReadonlyArray<ThreadId>,
  group: typeof ThreadGroup.Type | null,
) => sql<{ readonly id: ThreadId; readonly groupId: string | null }>`
  UPDATE threads SET thread_group = ${group ? JSON.stringify(group) : null}
  WHERE id IN ${sql.in(ids)}
  RETURNING id, json_extract(thread_group, '$.id') AS groupId
`

export const healGroups = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, project?: string) {
  const split = yield* sql<{ readonly owner: string; readonly groupId: string }>`
    SELECT COALESCE(project, cwd) AS owner, json_extract(thread_group, '$.id') AS groupId
    FROM threads WHERE thread_group IS NOT NULL AND coordinator IS NULL
      AND ${project === undefined ? sql`1` : sql`COALESCE(project, cwd) = ${project}`}
    GROUP BY 1, 2 HAVING COUNT(DISTINCT thread_group) > 1
  `

  if (split.length === 0) {
    return
  }

  yield* sql.withTransaction(
    Effect.forEach(
      split,
      ({ owner, groupId }) =>
        Effect.flatMap(readGroups(sql, owner, groupId), (groups) =>
          Effect.forEach(groups, ({ metadata, threads }) => assignGroup(sql, threads, metadata), {
            discard: true,
          }),
        ),
      { discard: true },
    ),
  )
})
