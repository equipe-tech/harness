import { installBoardReservations } from '@harness/thread-runtime/coordination'
import { Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

const groupId = (row: 'OLD' | 'NEW' | 't') =>
  `CASE WHEN json_valid(${row}.thread_group) THEN json_extract(${row}.thread_group, '$.id') END`

const boardOf = (row: 'OLD' | 'NEW' | 't') => `
  SELECT room FROM team_boards
  WHERE project = COALESCE(${row}.project, ${row}.cwd) AND group_id = ${groupId(row)}`

const newReader = `
  NEW.coordinator IS NULL AND NEW.archived_at IS NULL AND EXISTS (${boardOf('NEW')})`

const changedIdentity = `
  OLD.id IS NOT NEW.id OR COALESCE(OLD.project, OLD.cwd) IS NOT COALESCE(NEW.project, NEW.cwd)
  OR ${groupId('OLD')} IS NOT ${groupId('NEW')}`

const replacesHolder = `
  SELECT 1 FROM threads t WHERE (t.id = NEW.id OR t.origin_input = NEW.origin_input)
    AND t.coordinator IS NULL AND EXISTS (${boardOf('t')})`

const heldBoard = `OLD.coordinator IS NULL AND EXISTS (${boardOf('OLD')})`
const lostBoard = `${boardOf('OLD')} AND OLD.archived_at IS NULL`
const lostObjectives = `SELECT id FROM board_objectives WHERE room IN (${lostBoard})`

const settleDeparture = `
  SELECT RAISE(ABORT, 'Board requires a group') WHERE NOT EXISTS (
    SELECT 1 FROM threads WHERE coordinator IS NULL
      AND COALESCE(project, cwd) = COALESCE(OLD.project, OLD.cwd)
      AND json_valid(thread_group) AND json_extract(thread_group, '$.id') = ${groupId('OLD')}
  );

  UPDATE board_runs SET revoked = 1
    WHERE thread_id = OLD.id AND objective IN (${lostObjectives});
  UPDATE board_invitations SET retired = 1
    WHERE (thread_id = OLD.id OR source = OLD.id) AND objective IN (${lostObjectives});
  UPDATE board_tasks SET body = json_set(body, '$.state._tag', 'Suspended')
    WHERE owner = OLD.id AND objective IN (${lostObjectives})
      AND json_extract(body, '$.state._tag') = 'Claimed';
  UPDATE board_objectives SET revision = revision + 1,
    paused = CASE WHEN origin = OLD.id THEN 1 ELSE paused END
    WHERE room IN (${lostBoard});
  UPDATE team_boards SET revision = revision + 1 WHERE room IN (${lostBoard});`

const membershipColumns = 'id, coordinator, archived_at, thread_group, project, cwd'

const protectedRoom = 'EXISTS (SELECT 1 FROM team_boards WHERE room = OLD.id)'

const replacesRoom =
  'EXISTS (SELECT 1 FROM team_boards WHERE room = NEW.id OR group_id = NEW.group_id)'

const guardDeparture = `
  SELECT RAISE(ABORT, 'Board requires a remaining holder') WHERE NOT EXISTS (
    SELECT 1 FROM board_holders WHERE project = COALESCE(OLD.project, OLD.cwd)
      AND group_id = ${groupId('OLD')}
  );`

const triggers = [
  `CREATE TRIGGER IF NOT EXISTS board_restore_move BEFORE UPDATE OF ${membershipColumns} ON threads
WHEN (${changedIdentity}) AND EXISTS (${boardOf('NEW')})
  AND EXISTS (SELECT 1 FROM board_reservations WHERE thread_id = OLD.id AND action = 'Restore')
BEGIN
  SELECT RAISE(ABORT, 'Cannot move a restoring thread into a Board');
END`,
  `CREATE TRIGGER IF NOT EXISTS board_holder_update AFTER UPDATE OF ${membershipColumns} ON threads
WHEN (NEW.coordinator IS NOT NULL OR ${changedIdentity}) AND ${heldBoard}
BEGIN
  ${guardDeparture}
END`,
  `CREATE TRIGGER IF NOT EXISTS board_holder_delete AFTER DELETE ON threads
WHEN ${heldBoard}
BEGIN
  ${guardDeparture}
END`,
  `CREATE TRIGGER IF NOT EXISTS board_holder_open BEFORE INSERT ON team_boards
WHEN NOT EXISTS (
  SELECT 1 FROM board_holders WHERE project = NEW.project AND group_id = NEW.group_id
  GROUP BY project, group_id HAVING max(restoring) = 0
)
BEGIN
  SELECT RAISE(ABORT, 'Board requires a remaining holder');
END`,
  `CREATE TRIGGER IF NOT EXISTS board_membership_insert BEFORE INSERT ON threads
WHEN (${newReader}) OR EXISTS (${replacesHolder})
BEGIN
  SELECT RAISE(ABORT, 'Board membership requires admission');
END`,
  `CREATE TRIGGER IF NOT EXISTS board_membership_replace BEFORE UPDATE OF id, origin_input ON threads
WHEN EXISTS (${replacesHolder} AND t.id <> OLD.id)
BEGIN
  SELECT RAISE(ABORT, 'Cannot replace a board member');
END`,
  `CREATE TRIGGER IF NOT EXISTS board_membership_join BEFORE UPDATE OF ${membershipColumns} ON threads
WHEN (OLD.coordinator IS NOT NULL OR OLD.archived_at IS NOT NULL OR ${changedIdentity}) AND ${newReader}
BEGIN
  SELECT RAISE(ABORT, 'Board membership requires admission');
END`,
  `CREATE TRIGGER IF NOT EXISTS board_membership_leave AFTER UPDATE OF ${membershipColumns} ON threads
WHEN (NEW.coordinator IS NOT NULL OR (OLD.archived_at IS NULL AND NEW.archived_at IS NOT NULL)
  OR ${changedIdentity}) AND ${heldBoard}
BEGIN
  ${settleDeparture}
END`,
  `CREATE TRIGGER IF NOT EXISTS board_membership_delete AFTER DELETE ON threads
WHEN ${heldBoard}
BEGIN
  ${settleDeparture}
END`,
  `CREATE TRIGGER IF NOT EXISTS board_membership_room_delete BEFORE DELETE ON rooms
WHEN ${protectedRoom}
BEGIN
  SELECT RAISE(ABORT, 'Cannot delete the board room');
END`,
  `CREATE TRIGGER IF NOT EXISTS board_membership_room_insert BEFORE INSERT ON rooms
WHEN ${replacesRoom}
BEGIN
  SELECT RAISE(ABORT, 'Cannot replace the board room');
END`,
  `CREATE TRIGGER IF NOT EXISTS board_membership_room_update BEFORE UPDATE OF id, project, group_id ON rooms
WHEN (OLD.id IS NOT NEW.id OR OLD.project IS NOT NEW.project OR OLD.group_id IS NOT NEW.group_id)
  AND (${protectedRoom} OR ${replacesRoom})
BEGIN
  SELECT RAISE(ABORT, 'Cannot move the board room');
END`,
]

export const installBoardMembership = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  yield* installBoardReservations(sql)

  for (const trigger of triggers) {
    yield* sql.unsafe(trigger)
  }
})
