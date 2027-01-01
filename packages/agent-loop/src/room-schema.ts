import { roomWaitName } from '@harness/contracts/room'
import { Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

const prerequisites = (sql: SqlClient.SqlClient) =>
  sql`
    SELECT 1
    WHERE (SELECT COUNT(*) FROM pragma_table_info('thread_events')
      WHERE name IN ('thread_id', 'payload')) = 2
      AND (SELECT COUNT(*) FROM pragma_table_info('threads')
        WHERE name IN ('thread_group', 'archived_at', 'coordinator', 'project')) = 4
  `.pipe(Effect.map((rows) => rows.length > 0))

const wakeCause =
  "cause TEXT GENERATED ALWAYS AS (CASE WHEN id < 0 THEN 'Board' ELSE 'Post' END) VIRTUAL"

const tables = [
  `CREATE TABLE IF NOT EXISTS room_budgets (
  room TEXT PRIMARY KEY NOT NULL,
  preset TEXT NOT NULL CHECK (preset IN ('interactive', 'autonomous')),
  deadline INTEGER
) STRICT, WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS room_wakes (
  thread_id TEXT NOT NULL,
  id INTEGER NOT NULL,
  room TEXT NOT NULL,
  author TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  woken_at INTEGER NOT NULL,
  counted INTEGER NOT NULL DEFAULT 1 CHECK (counted IN (0, 1)),
  ${wakeCause},
  PRIMARY KEY (thread_id, id)
) STRICT, WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS room_blocked (
  thread_id TEXT NOT NULL,
  room TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  PRIMARY KEY (thread_id, room, sequence)
) STRICT, WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS rooms (
  id TEXT PRIMARY KEY NOT NULL,
  project TEXT NOT NULL,
  group_id TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
) STRICT, WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS room_posts (
  room TEXT NOT NULL,
  sequence INTEGER NOT NULL CHECK (sequence > 0),
  id TEXT NOT NULL UNIQUE,
  author TEXT,
  run_id TEXT,
  text TEXT NOT NULL,
  mentions TEXT NOT NULL CHECK (json_valid(mentions)),
  marks TEXT CHECK (marks IS NULL OR json_valid(marks)),
  posted_at INTEGER NOT NULL,
  PRIMARY KEY (room, sequence)
) STRICT, WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS room_unread (
  thread_id TEXT NOT NULL,
  room TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  mentioned INTEGER NOT NULL CHECK (mentioned IN (0, 1)),
  PRIMARY KEY (thread_id, room, sequence)
) STRICT, WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS room_deliveries (
  room TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  thread_id TEXT NOT NULL,
  input_id TEXT NOT NULL,
  state TEXT NOT NULL,
  reason TEXT,
  requested_at INTEGER NOT NULL,
  PRIMARY KEY (room, sequence, thread_id)
) STRICT, WITHOUT ROWID`,
]

const columns = {
  room_budgets: ['room', 'preset', 'deadline'],
  room_wakes: ['thread_id', 'id', 'room', 'author', 'sequence', 'woken_at', 'counted', 'cause'],
  room_blocked: ['thread_id', 'room', 'sequence'],
  rooms: ['id', 'project', 'group_id', 'created_at'],
  room_posts: [
    'room',
    'sequence',
    'id',
    'author',
    'run_id',
    'text',
    'mentions',
    'marks',
    'posted_at',
  ],
  room_unread: ['thread_id', 'room', 'sequence', 'mentioned'],
  room_deliveries: ['room', 'sequence', 'thread_id', 'input_id', 'state', 'reason', 'requested_at'],
}

const pairWindow = 5 * 60_000

export const roomWakePairFull = (thread: string, actor: string, instant: string) => `EXISTS (
        SELECT 1 FROM room_wakes
        WHERE thread_id = ${thread} AND author = ${actor}
          AND woken_at > ${instant} - ${pairWindow} AND woken_at <= ${instant}
        LIMIT 1 OFFSET 19
      )`

const definitions = [
  `CREATE INDEX IF NOT EXISTS room_wakes_budget ON room_wakes (room, counted, woken_at)`,
  `CREATE INDEX IF NOT EXISTS room_wakes_pair ON room_wakes (thread_id, author, woken_at)`,
  `CREATE TRIGGER IF NOT EXISTS room_budget_closed AFTER DELETE ON rooms
BEGIN
  DELETE FROM room_budgets WHERE room = OLD.id;
  DELETE FROM room_wakes WHERE room = OLD.id;
END`,
  `CREATE TRIGGER IF NOT EXISTS room_pair_check AFTER INSERT ON room_unread
WHEN EXISTS (SELECT 1 FROM room_wakes WHERE thread_id = NEW.thread_id)
BEGIN
  INSERT INTO room_blocked (thread_id, room, sequence)
    SELECT NEW.thread_id, NEW.room, NEW.sequence FROM room_posts p
    WHERE p.room = NEW.room AND p.sequence = NEW.sequence AND p.author IS NOT NULL
      AND ${roomWakePairFull('NEW.thread_id', 'p.author', 'p.posted_at')};
END`,
  `CREATE TRIGGER IF NOT EXISTS room_pair_read AFTER DELETE ON room_unread
BEGIN
  DELETE FROM room_blocked WHERE thread_id = OLD.thread_id AND room = OLD.room AND sequence = OLD.sequence;
END`,
  `CREATE TRIGGER IF NOT EXISTS room_budget_post AFTER INSERT ON room_posts
BEGIN
  UPDATE room_wakes SET counted = 0 WHERE NEW.author IS NULL AND room = NEW.room AND counted = 1;
  DELETE FROM room_wakes WHERE room = NEW.room AND counted = 0 AND woken_at <= NEW.posted_at - ${pairWindow};
END`,
  `CREATE TRIGGER IF NOT EXISTS room_budget_input AFTER INSERT ON thread_events
WHEN EXISTS (SELECT 1 FROM room_wakes)
  AND CASE WHEN json_valid(NEW.payload) THEN CASE json_extract(NEW.payload, '$._tag')
    WHEN 'QuestionAnswered' THEN json_type(NEW.payload, '$.teamQuestionSequence') IS NULL
    WHEN 'InputQueued' THEN json_type(NEW.payload, '$.origin') IS NULL
      AND json_type(NEW.payload, '$.background') IS NULL AND json_type(NEW.payload, '$.continuation') IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM room_deliveries
        WHERE thread_id = NEW.thread_id AND input_id = json_extract(NEW.payload, '$.inputId')
      )
  END END
BEGIN
  UPDATE room_wakes SET counted = 0
    WHERE room = (SELECT room FROM room_members WHERE thread_id = NEW.thread_id) AND counted = 1;
  DELETE FROM room_wakes
    WHERE room = (SELECT room FROM room_members WHERE thread_id = NEW.thread_id)
      AND counted = 0 AND woken_at <= NEW.recorded_at - ${pairWindow};
END`,
  `CREATE VIEW IF NOT EXISTS room_members AS
SELECT rooms.id AS room, threads.id AS thread_id
FROM threads JOIN rooms ON rooms.group_id = json_extract(threads.thread_group, '$.id')
WHERE json_valid(threads.thread_group)
  AND rooms.project = COALESCE(threads.project, threads.cwd)
  AND threads.coordinator IS NULL AND threads.archived_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS room_posts_user ON room_posts (room, sequence) WHERE author IS NULL`,
  `CREATE INDEX IF NOT EXISTS room_posts_run ON room_posts (author, run_id) WHERE run_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS room_unread_room ON room_unread (room)`,
  `CREATE INDEX IF NOT EXISTS room_deliveries_input ON room_deliveries (thread_id, input_id)`,
  `CREATE INDEX IF NOT EXISTS room_deliveries_sending
ON room_deliveries (thread_id, requested_at, sequence) WHERE state = 'Sending'`,
  `CREATE INDEX IF NOT EXISTS room_deliveries_pending_room
ON room_deliveries (room, sequence) WHERE state = 'Sending'`,
  `CREATE INDEX IF NOT EXISTS room_deliveries_sent
ON room_deliveries (requested_at, sequence) WHERE state = 'Sent'`,
  `CREATE TRIGGER IF NOT EXISTS room_unread_read AFTER INSERT ON thread_events
WHEN EXISTS (SELECT 1 FROM room_unread WHERE thread_id = NEW.thread_id)
  AND CASE WHEN json_valid(NEW.payload) THEN json_extract(NEW.payload, '$._tag') = 'RoomPostsRead' END
BEGIN
  DELETE FROM room_unread
  WHERE thread_id = NEW.thread_id AND room = json_extract(NEW.payload, '$.room')
    AND sequence <= json_extract(NEW.payload, '$.through');
END`,
  `CREATE TRIGGER IF NOT EXISTS room_unread_left
AFTER UPDATE OF thread_group, archived_at, coordinator, project, cwd ON threads
WHEN EXISTS (SELECT 1 FROM room_unread WHERE thread_id = NEW.id)
BEGIN
  DELETE FROM room_unread WHERE thread_id = NEW.id AND NOT EXISTS (
    SELECT 1 FROM room_members
    WHERE room_members.room = room_unread.room AND room_members.thread_id = NEW.id
  );
END`,
  `CREATE TRIGGER IF NOT EXISTS room_unread_forgotten AFTER DELETE ON threads
WHEN EXISTS (SELECT 1 FROM rooms)
BEGIN
  DELETE FROM room_unread WHERE thread_id = OLD.id;
  UPDATE room_deliveries SET state = 'Left' WHERE thread_id = OLD.id AND state = 'Sending';
END`,
  `CREATE TRIGGER IF NOT EXISTS room_closed AFTER DELETE ON rooms
BEGIN
  DELETE FROM room_unread WHERE room = OLD.id;
  DELETE FROM room_deliveries WHERE room = OLD.id;
  DELETE FROM room_posts WHERE room = OLD.id;
END`,
]

const roomWait = "input_id IS NULL AND json_extract(watch, '$.target.kind') = 'room'"

const watchDefinitions = [
  `CREATE INDEX IF NOT EXISTS room_watch_target ON background_waits (json_extract(watch, '$.target.room'))
WHERE ${roomWait}`,
  `CREATE TRIGGER IF NOT EXISTS room_watch_closed AFTER DELETE ON rooms
BEGIN
  DELETE FROM background_waits WHERE ${roomWait} AND json_extract(watch, '$.target.room') = OLD.id;
END`,
  `CREATE TRIGGER IF NOT EXISTS room_watch_left
AFTER UPDATE OF thread_group, archived_at, coordinator, project, cwd ON threads
WHEN EXISTS (SELECT 1 FROM background_waits WHERE thread_id = NEW.id AND ${roomWait})
BEGIN
  DELETE FROM background_waits WHERE thread_id = NEW.id AND ${roomWait} AND NOT EXISTS (
    SELECT 1 FROM room_members
    WHERE thread_id = NEW.id AND room = json_extract(background_waits.watch, '$.target.room')
  );
END`,
  `CREATE TRIGGER IF NOT EXISTS room_watch_renamed AFTER UPDATE OF thread_group ON threads
WHEN json_valid(NEW.thread_group)
  AND EXISTS (SELECT 1 FROM background_waits WHERE thread_id = NEW.id AND ${roomWait})
BEGIN
  UPDATE background_waits SET name = '${roomWaitName('')}' || json_extract(NEW.thread_group, '$.name')
    WHERE thread_id = NEW.id AND ${roomWait};
END`,
  `CREATE TRIGGER IF NOT EXISTS room_watch_forgotten AFTER DELETE ON threads
BEGIN
  DELETE FROM background_waits WHERE thread_id = OLD.id AND ${roomWait};
END`,
  `CREATE TRIGGER IF NOT EXISTS room_wake_cancelled AFTER DELETE ON background_waits
WHEN OLD.input_id IS NULL AND json_extract(OLD.watch, '$.target.kind') = 'room'
BEGIN
  DELETE FROM room_wakes WHERE thread_id = OLD.thread_id AND id = OLD.id;
END`,
  `CREATE TRIGGER IF NOT EXISTS room_wake_read AFTER INSERT ON thread_events
WHEN EXISTS (SELECT 1 FROM background_waits WHERE thread_id = NEW.thread_id AND ${roomWait})
  AND CASE WHEN json_valid(NEW.payload) THEN json_extract(NEW.payload, '$._tag') = 'RoomPostsRead' END
BEGIN
  DELETE FROM room_wakes WHERE thread_id = NEW.thread_id AND id IN (
    SELECT id FROM background_waits WHERE thread_id = NEW.thread_id AND ${roomWait}
      AND json_extract(watch, '$.target.room') = json_extract(NEW.payload, '$.room')
  );
  UPDATE background_waits SET watch = json_remove(watch, '$.outcome')
    WHERE thread_id = NEW.thread_id AND ${roomWait}
      AND json_extract(watch, '$.target.room') = json_extract(NEW.payload, '$.room')
      AND json_extract(watch, '$.outcome.result') = 'met';
END`,
]

const roomDefinitions = (sql: SqlClient.SqlClient) =>
  sql`SELECT 1 FROM pragma_table_info('background_waits') WHERE name = 'watch'`.pipe(
    Effect.map((rows) => (rows.length ? [...definitions, ...watchDefinitions] : definitions)),
  )

export const roomsReady = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  if (!(yield* prerequisites(sql))) {
    return true
  }

  const fields = yield* sql<{ readonly field: string }>`
    SELECT t.name || '.' || c.name AS field
    FROM sqlite_schema t JOIN pragma_table_xinfo(t.name) c
    WHERE t.type = 'table' AND t.name IN ${sql.in(Object.keys(columns))}
  `

  const present = new Set(fields.map(({ field }) => field))

  for (const [table, names] of Object.entries(columns)) {
    if (!names.every((name) => present.has(`${table}.${name}`))) {
      return false
    }
  }

  const rows = yield* sql<{ readonly definition: string }>`
    SELECT sql AS definition FROM sqlite_schema
    WHERE name GLOB 'room_*' AND type IN ('view', 'trigger', 'index')
  `

  const saved = new Set(rows.map(({ definition }) => definition))

  return (yield* roomDefinitions(sql)).every((definition) =>
    saved.has(definition.replace(' IF NOT EXISTS', '')),
  )
})

export const installRooms = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  if (!(yield* prerequisites(sql))) {
    return
  }

  yield* sql`DROP TRIGGER IF EXISTS room_budget_input`

  for (const statement of [...tables, ...(yield* roomDefinitions(sql))]) {
    yield* sql.unsafe(statement)
  }

  const [cause] = yield* sql`SELECT 1 FROM pragma_table_xinfo('room_wakes') WHERE name = 'cause'`

  if (!cause) {
    yield* sql.unsafe(`ALTER TABLE room_wakes ADD COLUMN ${wakeCause}`)
  }
})
