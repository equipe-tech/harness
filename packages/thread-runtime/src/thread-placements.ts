import type { ThreadId } from '@harness/contracts/ids'
import type { PlaceThreads, PlacementSide } from '@harness/contracts/thread-placement'
import { Clock, Effect } from 'effect'
import type { SqlClient, Statement } from 'effect/sql'

import { admitReaders } from './board-admission.ts'
import { confirmsGroups, invalidMembers, requireMembers } from './group-members.ts'
import { endRooms, groupsOf } from './room-logs.ts'
import { assignGroup, healGroups, readGroups } from './thread-groups.ts'

type Row = { readonly id: ThreadId; readonly owner: string; readonly position: number }

const smallestStep = 2 ** -10
const firstSpread = 32
const openSpace = 60_000

const orderedRows = (sql: SqlClient.SqlClient, moved: ReadonlyArray<ThreadId>) => {
  const select = (where: Statement.Fragment, order: Statement.Fragment, limit: number) => sql<Row>`
    SELECT id, COALESCE(project, cwd) AS owner, position FROM threads
    WHERE coordinator IS NULL AND NOT (id IN ${sql.in(moved)}) AND ${where}
    ORDER BY ${order} LIMIT ${limit}
  `

  return {
    above: ({ id, owner, position }: Row) =>
      select(
        sql`position >= ${position}
          AND (position > ${position} OR (COALESCE(project, cwd), id) < (${owner}, ${id}))`,
        sql`position, COALESCE(project, cwd) DESC, id DESC`,
        1,
      ).pipe(Effect.map(([row]) => row)),
    below: (row: Row | undefined, limit: number) =>
      select(
        row === undefined
          ? sql`1`
          : sql`position <= ${row.position}
              AND (position < ${row.position} OR (COALESCE(project, cwd), id) > (${row.owner}, ${row.id}))`,
        sql`position DESC, COALESCE(project, cwd), id`,
        limit,
      ),
  }
}

const readAnchor = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, id: ThreadId) {
  yield* sql`UPDATE threads SET position = 0 WHERE position IS NULL AND coordinator IS NULL`

  const [anchor] = yield* sql<Row>`
    SELECT id, COALESCE(project, cwd) AS owner, position FROM threads WHERE id = ${id}
  `

  return anchor ?? (yield* invalidMembers())
})

const newPositions = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  moved: ReadonlyArray<ThreadId>,
  anchor: Row,
  side: PlacementSide,
) {
  const rows = orderedRows(sql, moved)
  const previous = side === 'Below' ? anchor : yield* rows.above(anchor)

  const upper =
    previous?.position ??
    Math.max(yield* Clock.currentTimeMillis, anchor.position + moved.length + 1)

  for (let spread = 0; ; spread = Math.max(firstSpread, spread * 2)) {
    const next = yield* rows.below(previous, spread + 1)
    const shifted = next.slice(0, spread)
    const lower = next[spread]?.position ?? (shifted.at(-1)?.position ?? upper) - openSpace
    const ids = [...moved, ...shifted.map(({ id }) => id)]
    const step = (upper - lower) / (ids.length + 1)

    if (step >= smallestStep) {
      return ids.map((id, index) => ({ id, position: upper - step * (index + 1) }))
    }
  }
})

const inListedOrder = (sql: SqlClient.SqlClient, ids: ReadonlyArray<ThreadId>) =>
  sql<{ readonly id: ThreadId }>`
    SELECT id FROM threads WHERE id IN ${sql.in(ids)}
    ORDER BY position DESC, COALESCE(project, cwd), id
  `.pipe(Effect.map((rows) => rows.map(({ id }) => id)))

const changeGroup = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  project: string,
  group: string | null,
  ids: ReadonlyArray<ThreadId>,
) {
  if (ids.length === 0) {
    return
  }

  if (group === null) {
    yield* assignGroup(sql, ids, null)

    return
  }

  yield* healGroups(sql, project)

  const [found] = yield* readGroups(sql, project, group)

  if (!found) {
    return yield* invalidMembers()
  }

  yield* assignGroup(sql, ids, found.metadata)
})

export const placeThreads = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  {
    project,
    expectedMemberships,
    group,
    anchor,
    side,
    deletesRooms,
    confirmsTeam,
  }: typeof PlaceThreads.Type,
) {
  const ids = expectedMemberships.map(({ thread }) => thread)

  if (ids.length === 0) {
    return yield* invalidMembers()
  }

  const members = yield* requireMembers(sql, project, [...ids, anchor])
  const target = members.find(({ id }) => id === anchor)

  if (
    !confirmsGroups(
      members.filter(({ id }) => id !== anchor),
      expectedMemberships,
    ) ||
    (group !== undefined && target?.groupId !== group)
  ) {
    return yield* invalidMembers()
  }

  if (group !== undefined) {
    const previous = yield* groupsOf(sql, ids)

    const joining = expectedMemberships
      .filter((member) => member.group !== group)
      .map(({ thread }) => thread)

    const change = changeGroup(sql, project, group, joining)

    yield* group === null
      ? change
      : admitReaders(sql, { project, group }, joining, confirmsTeam, change)

    yield* endRooms(sql, project, previous, deletesRooms)
  }

  const row = yield* readAnchor(sql, anchor)
  const moved = yield* inListedOrder(sql, ids)
  const positions = yield* newPositions(sql, moved, row, side)

  yield* sql`
    UPDATE threads SET position = item.position FROM (
      SELECT json_extract(value, '$.id') AS id, json_extract(value, '$.position') AS position
      FROM json_each(${JSON.stringify(positions)})
    ) item WHERE threads.id = item.id
  `

  return yield* sql<{ readonly thread: ThreadId; readonly position: number }>`
    SELECT id AS thread, position FROM threads WHERE id IN ${sql.in(ids)}
  `
})
