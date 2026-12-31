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

const tables = [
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

const definitions = [
  `CREATE VIEW IF NOT EXISTS room_members AS
SELECT rooms.id AS room, threads.id AS thread_id
FROM threads JOIN rooms ON rooms.group_id = json_extract(threads.thread_group, '$.id')
WHERE json_valid(threads.thread_group)
  AND rooms.project = COALESCE(threads.project, threads.cwd)
  AND threads.coordinator IS NULL AND threads.archived_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS room_posts_run ON room_posts (author, run_id) WHERE run_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS room_unread_room ON room_unread (room)`,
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

const requiredDefinitions = definitions.map((statement) => statement.replace(' IF NOT EXISTS', ''))

export const roomsReady = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  if (!(yield* prerequisites(sql))) {
    return true
  }

  const fields = yield* sql<{ readonly field: string }>`
    SELECT t.name || '.' || c.name AS field
    FROM sqlite_schema t JOIN pragma_table_info(t.name) c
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

  return requiredDefinitions.every((definition) => saved.has(definition))
})

export const installRooms = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  if (!(yield* prerequisites(sql))) {
    return
  }

  for (const statement of [...tables, ...definitions]) {
    yield* sql.unsafe(statement)
  }
})
