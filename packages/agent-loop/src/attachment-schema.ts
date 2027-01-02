import { Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

export const uploadTableNameTaken = (sql: SqlClient.SqlClient) =>
  sql`
    SELECT 1 FROM sqlite_schema
    WHERE type <> 'trigger' AND name = 'attachment_uploads' COLLATE NOCASE
  `.pipe(Effect.map((objects) => objects.length > 0))

export const createAttachmentUploads = (sql: SqlClient.SqlClient) => sql`
  CREATE TABLE IF NOT EXISTS attachment_uploads (
    id TEXT PRIMARY KEY NOT NULL,
    sha256 TEXT NOT NULL,
    name TEXT NOT NULL,
    media_type TEXT NOT NULL,
    size INTEGER NOT NULL
  ) WITHOUT ROWID
`

export const installAttachmentUploads = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  if (!(yield* uploadTableNameTaken(sql))) {
    yield* createAttachmentUploads(sql)
  }
})
