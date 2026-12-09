import { Effect, Option } from 'effect'
import type { SqlClient } from 'effect/sql'

import { ThreadCatalogError } from './thread-catalog-error.ts'

const defaultFolderSetting = 'default_folder'

export const migrateWorkspaceSettings = (sql: SqlClient.SqlClient) =>
  sql`
    CREATE TABLE IF NOT EXISTS workspace_settings (
      name TEXT PRIMARY KEY NOT NULL,
      value TEXT NOT NULL
    ) WITHOUT ROWID
  `.pipe(Effect.asVoid)

export const storedWorkspaceSettings = (sql: SqlClient.SqlClient) => ({
  defaultFolder: sql<{ readonly value: string }>`
    SELECT value FROM workspace_settings WHERE name = ${defaultFolderSetting}
  `.pipe(
    Effect.map((rows) => Option.fromNullishOr(rows[0]?.value)),
    Effect.mapError((cause) => new ThreadCatalogError({ operation: 'find', cause })),
  ),
  saveDefaultFolder: (path: string) =>
    sql`
      INSERT INTO workspace_settings (name, value) VALUES (${defaultFolderSetting}, ${path})
      ON CONFLICT (name) DO UPDATE SET value = excluded.value
    `.pipe(
      Effect.asVoid,
      Effect.mapError((cause) => new ThreadCatalogError({ operation: 'update', cause })),
    ),
})
