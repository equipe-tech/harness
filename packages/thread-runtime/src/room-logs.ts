import type { RoomLog } from '@harness/contracts/coordination'
import type { ThreadId } from '@harness/contracts/ids'
import { RoomError } from '@harness/contracts/room'
import { Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

import { invalidMembers } from './group-members.ts'

type Group = { readonly project: string; readonly group: string; readonly name: string }

export const groupsOf = (sql: SqlClient.SqlClient, ids: ReadonlyArray<ThreadId>) => sql<Group>`
  SELECT DISTINCT COALESCE(project, cwd) AS project, json_extract(thread_group, '$.id') AS "group",
    json_extract(thread_group, '$.name') AS name
  FROM threads
  WHERE id IN ${sql.in(ids)} AND coordinator IS NULL AND json_valid(thread_group)
    AND EXISTS (SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'rooms')
`

const unheldRooms = (
  sql: SqlClient.SqlClient,
  project: string,
  groups: ReadonlyArray<Group>,
  except?: ThreadId,
) => sql<{ id: RoomLog['room']; group: string; sequence: number }>`
  SELECT rooms.id, rooms.group_id AS "group", (
    SELECT COALESCE(MAX(sequence), 0) FROM room_posts WHERE room = rooms.id
  ) AS sequence
  FROM rooms
  WHERE rooms.project = ${project}
    AND rooms.group_id IN (SELECT value FROM json_each(${JSON.stringify(groups.map(({ group }) => group))}))
    AND NOT EXISTS (
      SELECT 1 FROM threads
      WHERE coordinator IS NULL AND COALESCE(project, cwd) = rooms.project
        AND json_valid(thread_group) AND json_extract(thread_group, '$.id') = rooms.group_id
        ${except === undefined ? sql`` : sql`AND id <> ${except}`}
    )
`

export const lastRoomOf = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, id: ThreadId) {
  const groups = yield* groupsOf(sql, [id])
  const [group] = groups

  if (!group) {
    return
  }

  const [room] = yield* unheldRooms(sql, group.project, groups, id)

  return room && { ...room, name: group.name }
})

export const endRooms = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  project: string,
  groups: ReadonlyArray<Group>,
  allowed?: ReadonlyArray<RoomLog>,
) {
  if (!groups.length) {
    return
  }

  const rooms = yield* unheldRooms(sql, project, groups)

  if (!rooms.length) {
    return
  }

  const confirmations = new Map(allowed?.map((log) => [log.group, log]))

  for (const { group, id, sequence } of rooms) {
    const confirmed = confirmations.get(group)

    if (!confirmed) {
      if (sequence === 0) {
        continue
      }

      return yield* invalidMembers()
    }

    if (confirmed.room !== id || confirmed.sequence !== sequence) {
      return yield* new RoomError({ reason: 'Changed' })
    }
  }

  yield* sql`DELETE FROM rooms WHERE id IN ${sql.in(rooms.map(({ id }) => id))}`
})
