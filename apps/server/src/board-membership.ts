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
    paused = CASE WHEN id IN (SELECT objective FROM board_reviewers WHERE reviewer=OLD.id)
      THEN 1 ELSE paused END
    WHERE room IN (${lostBoard}) AND id NOT IN (
      SELECT objective FROM board_reviewers WHERE sealed_revision IS NOT NULL
    );
  UPDATE board_reviewers SET reviewer=NULL, generation=generation+1
    WHERE reviewer=OLD.id AND objective IN (${lostObjectives});
  UPDATE board_reviewers SET cause=OLD.id,cause_at=CAST(unixepoch('subsec')*1000 AS INTEGER)
    WHERE reviewer IS NOT NULL AND sealed_revision IS NULL AND objective IN (${lostObjectives});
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

const admission = `CREATE TRIGGER board_membership_insert BEFORE INSERT ON threads
WHEN EXISTS (${replacesHolder}) OR ((${newReader}) AND NOT EXISTS (
  SELECT 1 FROM board_peer_starts p JOIN board_invitations i USING(input_id)
  JOIN board_objectives o ON o.id=i.objective JOIN team_boards b ON b.room=o.room
  JOIN agent_thread_starts s ON s.id=i.thread_id AND s.origin_input=i.input_id
  WHERE p.state='Placing' AND i.retired=0 AND i.thread_id=NEW.id AND i.input_id=NEW.origin_input
    AND s.request_digest IS NOT NULL AND s.allocation IS NOT NULL AND NEW.read_only=0
    AND b.project=COALESCE(NEW.project,NEW.cwd) AND b.group_id=${groupId('NEW')}
    AND NEW.origin_group=b.group_id AND o.paused=0
    AND NOT EXISTS (SELECT 1 FROM threads WHERE id=NEW.id OR origin_input=NEW.origin_input)
))
BEGIN
  SELECT RAISE(ABORT, 'Board membership requires admission');
END`

const peerStarts = `CREATE TABLE IF NOT EXISTS board_peer_starts (
  input_id TEXT PRIMARY KEY NOT NULL REFERENCES board_dispatches(input_id),
  operation TEXT NOT NULL REFERENCES board_operations(id),
  state TEXT NOT NULL CHECK(state IN ('Reserved','Placing','Joined'))
) STRICT, WITHOUT ROWID`

const pendingPeer = (thread: string) => `
  SELECT i.input_id FROM threads t JOIN board_peer_starts p ON p.input_id=t.origin_input
  JOIN board_invitations i USING(input_id)
  WHERE t.id=${thread} AND i.thread_id=t.id AND p.state='Joined' AND i.retired=0
    AND NOT EXISTS (SELECT 1 FROM board_runs r WHERE r.thread_id=t.id AND r.input_id=i.input_id)`

const triggers = [
  peerStarts,
  `CREATE TRIGGER IF NOT EXISTS board_peer_private_input AFTER INSERT ON thread_events
WHEN CASE WHEN json_valid(NEW.payload) THEN
  json_extract(NEW.payload,'$._tag') IN ('InputQueued','InputAccepted','QuestionAnswered')
END
BEGIN
  UPDATE board_invitations SET retired=1
    WHERE input_id IN (${pendingPeer('NEW.thread_id')})
      AND input_id IS NOT json_extract(NEW.payload,'$.inputId');
END`,
  `CREATE TRIGGER IF NOT EXISTS board_peer_settings AFTER UPDATE OF model,thinking,speed,account,cwd,origin_input ON threads
WHEN OLD.model IS NOT NEW.model OR OLD.thinking IS NOT NEW.thinking OR OLD.speed IS NOT NEW.speed
  OR OLD.account IS NOT NEW.account OR OLD.cwd IS NOT NEW.cwd OR OLD.origin_input IS NOT NEW.origin_input
BEGIN
  UPDATE board_invitations SET retired=1
    WHERE input_id=OLD.origin_input AND thread_id=OLD.id AND EXISTS (
      SELECT 1 FROM board_peer_starts p WHERE p.input_id=OLD.origin_input AND p.state='Joined'
    ) AND NOT EXISTS (
      SELECT 1 FROM board_runs r WHERE r.thread_id=OLD.id AND r.input_id=OLD.origin_input
    );
END`,
  'CREATE INDEX IF NOT EXISTS board_peer_batch ON board_peer_starts(operation)',
  `CREATE TRIGGER IF NOT EXISTS board_peer_joined AFTER INSERT ON threads
WHEN EXISTS (SELECT 1 FROM board_peer_starts WHERE input_id=NEW.origin_input AND state='Placing')
BEGIN
  UPDATE board_peer_starts SET state='Joined' WHERE input_id=NEW.origin_input;
  UPDATE team_boards SET revision=revision+1 WHERE room IN (
    SELECT o.room FROM board_objectives o JOIN board_invitations i ON i.objective=o.id
    WHERE i.input_id=NEW.origin_input AND i.thread_id=NEW.id
  );
END`,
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

  const [legacy] = yield* sql`
    SELECT 1 FROM sqlite_schema WHERE type='trigger' AND name IN ('board_membership_leave','board_membership_delete')
      AND instr(sql,'board_reviewers')=0
  `

  if (legacy) {
    yield* sql`DROP TRIGGER IF EXISTS board_membership_leave`

    yield* sql`DROP TRIGGER IF EXISTS board_membership_delete`
  }

  for (const trigger of triggers) {
    yield* sql.unsafe(trigger)
  }

  const [current] =
    yield* sql`SELECT sql FROM sqlite_schema WHERE type='trigger' AND name='board_membership_insert'`

  if (current?.sql !== admission) {
    yield* sql`DROP TRIGGER IF EXISTS board_membership_insert`

    yield* sql.unsafe(admission)
  }
})
