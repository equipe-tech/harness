import { searchMessages } from '@harness/agent-loop/message-search'
import { ThreadId } from '@harness/contracts/ids'
import type { MessageMatch, MessageSearch } from '@harness/contracts/message-search'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'
import { SqlClient, SqlSchema } from 'effect/sql'

import { savedColumns, savedTables } from './saved-columns.ts'
import { unavailable } from './workspace-unavailable.ts'

const SearchedThread = Schema.Struct({
  id: ThreadId,
  last: Schema.Natural,
  activeAt: Schema.NullOr(Schema.Number),
  pinned: Schema.BooleanFromBit,
  settled: Schema.BooleanFromBit,
})

const searchedThreads = (
  sql: SqlClient.SqlClient,
  tables: Effect.Success<ReturnType<typeof savedTables>>,
) => {
  const { listed, lifecycle } = savedColumns(sql, tables)

  const started = tables.starts
    ? sql`NOT EXISTS (SELECT 1 FROM thread_starts s WHERE s.id = t.id)`
    : sql`1`

  return SqlSchema.findAll({
    Request: Schema.Void,
    Result: SearchedThread,
    execute: () => sql`
      SELECT t.id, e.sequence AS last, e.recorded_at AS activeAt, t.pinned_at IS NOT NULL AS pinned,
        COALESCE(json_extract(${lifecycle}, '$.state') = 'Completed', 0) AS settled
      FROM threads t CROSS JOIN thread_events e ON e.thread_id = t.id
        AND e.sequence = (SELECT MAX(sequence) FROM thread_events WHERE thread_id = t.id)
      WHERE t.archived_at IS NULL AND t.coordinator IS NULL AND ${listed} AND ${started}
      ORDER BY e.recorded_at DESC, t.id
    `,
  })(undefined)
}

export const searchThreadMessages = (
  request: MessageSearch,
): Effect.Effect<ReadonlyArray<MessageMatch>, WorkspaceError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const tables = yield* savedTables(sql)

    return tables.threads && tables.events
      ? yield* searchMessages(request, yield* searchedThreads(sql, tables))
      : []
  }).pipe(Effect.mapError(unavailable))
