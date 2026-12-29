import { groupLook, GroupLook, ThreadGroup, ThreadGroupIcon } from '@harness/contracts/coordination'
import { ThreadId } from '@harness/contracts/ids'
import { Effect, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'

const decodeGroups = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      id: ThreadGroup.fields.id,
      name: ThreadGroup.fields.name,
      icon: Schema.NullOr(ThreadGroupIcon),
      look: Schema.NullOr(Schema.fromJsonString(GroupLook)),
      threads: Schema.fromJsonString(Schema.Array(ThreadId)),
    }),
  ),
)

const isIcon = Schema.is(ThreadGroupIcon)

const savedLook = (look: GroupLook) => {
  const { glyph, color } = look

  if (!isIcon(glyph)) {
    return { look }
  }

  return { icon: glyph, ...(color && { look }) }
}

export const groupMetadata = (
  name: string,
  look?: GroupLook | null,
  id?: string,
): typeof ThreadGroup.Type => ({
  id: id ?? crypto.randomUUID(),
  name,
  ...(look && savedLook(look)),
})

export const readGroups = (sql: SqlClient.SqlClient, project: string, group?: string) =>
  sql`
    SELECT json_extract(thread_group, '$.id') AS id,
      substr(MIN((CASE WHEN json_extract(thread_group, '$.look') IS NOT NULL THEN 2
          WHEN json_extract(thread_group, '$.icon') IS NOT NULL THEN 1 ELSE 0 END)
        || json_extract(thread_group, '$.name')), 2) AS name,
      MAX(json_extract(thread_group, '$.icon')) AS icon,
      MAX(json_extract(thread_group, '$.look')) AS look,
      json_group_array(threads.id ORDER BY threads.id) AS threads
    FROM threads WHERE thread_group IS NOT NULL AND coordinator IS NULL
      AND COALESCE(project, cwd) = ${project}
      AND ${group === undefined ? sql`1` : sql`json_extract(thread_group, '$.id') = ${group}`}
    GROUP BY 1 ORDER BY 2, 1
  `.pipe(
    Effect.flatMap(decodeGroups),
    Effect.map((groups) =>
      groups.map(({ id, name, icon, look, threads }) => ({
        metadata: groupMetadata(
          name,
          groupLook({ ...(icon && { icon }), ...(look && { look }) }),
          id,
        ),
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
