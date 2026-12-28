import type { SqlClient } from 'effect/sql'

export const workerRow = (sql: SqlClient.SqlClient) =>
  sql.literal('(t.coordinator IS NOT NULL AND t.side_access IS NULL)')

export const ordinaryRow = (sql: SqlClient.SqlClient) =>
  sql.literal('(t.coordinator IS NULL OR t.side_access IS NOT NULL)')
