import type { ConfirmedTeam } from '@harness/contracts/coordination'
import type { RoomId, ThreadId } from '@harness/contracts/ids'
import { RoomError } from '@harness/contracts/room'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

type BoardTarget =
  | { readonly project: string; readonly group: string }
  | { readonly thread: ThreadId }

const boardTarget = (sql: SqlClient.SqlClient, target: BoardTarget) => {
  if ('thread' in target) {
    return sql`(project, group_id) = (
      SELECT COALESCE(project, cwd), json_extract(thread_group, '$.id')
      FROM threads WHERE id = ${target.thread} AND coordinator IS NULL AND json_valid(thread_group)
    )`
  }

  return sql`project = ${target.project} AND group_id = ${target.group}`
}

const server = crypto.randomUUID()

export const installBoardReservations = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  yield* sql`CREATE TABLE IF NOT EXISTS board_reservations (
    thread_id TEXT PRIMARY KEY NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('Delete', 'Restore')),
    server TEXT NOT NULL
  ) STRICT, WITHOUT ROWID`

  yield* sql`DELETE FROM board_reservations WHERE server <> ${server}`

  yield* sql`CREATE TABLE IF NOT EXISTS board_admissions (
    thread_id TEXT PRIMARY KEY NOT NULL,
    room TEXT NOT NULL
  ) STRICT, WITHOUT ROWID`

  yield* sql`CREATE VIEW IF NOT EXISTS board_holders AS
    SELECT id, COALESCE(project, cwd) AS project,
      CASE WHEN json_valid(thread_group) THEN json_extract(thread_group, '$.id') END AS group_id,
      action IS 'Restore' AS restoring
    FROM threads LEFT JOIN board_reservations ON thread_id = id
    WHERE coordinator IS NULL AND action IS NOT 'Delete'`
})

const boardInstalled = (sql: SqlClient.SqlClient) => sql`
  SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'team_boards'
`

const unavailable = () => Effect.fail(new WorkspaceError({ reason: 'Unavailable' }))

const deletionChanged = () => Effect.fail(new WorkspaceError({ reason: 'DeletionChanged' }))

const changed = () => new RoomError({ reason: 'Changed' })

export const confirmedTeam = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  target: BoardTarget,
  confirmed?: ConfirmedTeam,
) {
  const [installed] = yield* boardInstalled(sql)

  const [board] = installed
    ? yield* sql<{ readonly room: RoomId }>`
        SELECT room FROM team_boards WHERE ${boardTarget(sql, target)}
      `
    : []

  if (!board) {
    return confirmed ? yield* changed() : undefined
  }

  if (!confirmed) {
    return yield* new WorkspaceError({ reason: 'InvalidSettings' })
  }

  const readers = yield* sql<{ readonly id: ThreadId }>`
    SELECT thread_id AS id FROM room_members WHERE room = ${board.room}
  `

  const seen = new Set(confirmed.readers)

  return confirmed.room === board.room &&
    readers.length === seen.size &&
    readers.every(({ id }) => seen.has(id))
    ? board.room
    : yield* changed()
})

export const admitReaders = <A, E>(
  sql: SqlClient.SqlClient,
  target: BoardTarget,
  threads: ReadonlyArray<ThreadId>,
  confirmed: ConfirmedTeam | undefined,
  join: Effect.Effect<A, E>,
) =>
  sql.withTransaction(
    Effect.gen(function* () {
      const room = threads.length > 0 ? yield* confirmedTeam(sql, target, confirmed) : undefined

      if (room === undefined) {
        return yield* join
      }

      yield* sql`
        INSERT INTO board_admissions (thread_id, room)
        SELECT id, ${room} FROM threads
        WHERE id IN ${sql.in(threads)} AND coordinator IS NULL AND side_access IS NULL
      `

      const joined = yield* join

      yield* sql`DELETE FROM board_admissions`

      return joined
    }),
  )

export const reserveBoardChange = (
  sql: SqlClient.SqlClient,
  thread: ThreadId,
  action: 'Delete' | 'Restore',
  confirmed?: ConfirmedTeam,
) => {
  const reserve = Effect.gen(function* () {
    if (!(yield* boardInstalled(sql)).length) {
      return false
    }

    const rows = yield* sql`
      INSERT INTO board_reservations (thread_id, action, server)
      VALUES (${thread}, ${action}, ${server})
      ON CONFLICT DO NOTHING RETURNING thread_id
    `

    if (!rows.length) {
      return yield* new WorkspaceError({ reason: 'Busy' })
    }

    if (action === 'Restore') {
      yield* confirmedTeam(sql, { thread }, confirmed)

      return true
    }

    const [denied] = yield* sql`
      SELECT 1 FROM team_boards WHERE ${boardTarget(sql, { thread })}
        AND NOT EXISTS (SELECT 1 FROM board_holders h
          WHERE h.project = team_boards.project AND h.group_id = team_boards.group_id)
    `

    if (denied) {
      return yield* new WorkspaceError({ reason: 'InvalidSettings' })
    }

    return true
  })

  return Effect.acquireRelease(
    sql
      .withTransaction(reserve)
      .pipe(
        Effect.catchTag('SqlError', unavailable),
        Effect.catchTag('RoomError', deletionChanged),
      ),
    (reserved) =>
      reserved
        ? sql`DELETE FROM board_reservations WHERE thread_id = ${thread} AND server = ${server}`.pipe(
            Effect.catch(() =>
              Effect.logWarning('Could not release a Board reservation.', { thread, action }),
            ),
          )
        : Effect.void,
  )
}

export const checkRestore = (
  sql: SqlClient.SqlClient,
  thread: ThreadId,
  confirmed: ConfirmedTeam | undefined,
) =>
  confirmedTeam(sql, { thread }, confirmed).pipe(
    Effect.asVoid,
    Effect.catchTag('SqlError', unavailable),
    Effect.catchTag('RoomError', deletionChanged),
  )

export const requireUnprotectedGroup = Effect.fnUntraced(
  function* (
    sql: SqlClient.SqlClient,
    target: BoardTarget,
    reason: 'InvalidSettings' | 'Unauthorized' = 'InvalidSettings',
  ) {
    const [installed] = yield* boardInstalled(sql)

    if (installed) {
      const [board] = yield* sql`SELECT 1 FROM team_boards WHERE ${boardTarget(sql, target)}`

      if (board) {
        return yield* new WorkspaceError({ reason })
      }
    }
  },
  Effect.catchTag('SqlError', unavailable),
)
