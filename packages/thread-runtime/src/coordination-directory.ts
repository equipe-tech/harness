import { ThreadId } from '@harness/contracts/ids'
import { ThreadLifecycle } from '@harness/contracts/thread-lifecycle'
import { Effect, Schema } from 'effect'
import type { SqlClient, Statement } from 'effect/sql'

const decodeDirectory = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      id: ThreadId,
      location: Schema.String,
      readSequence: Schema.Natural,
      readOnly: Schema.BooleanFromBit,
      title: Schema.NullOr(Schema.String),
      pinnedAt: Schema.NullOr(Schema.Number),
      groupId: Schema.NullOr(Schema.String),
      lifecycle: Schema.NullOr(Schema.fromJsonString(ThreadLifecycle)),
      sequence: Schema.Natural,
    }),
  ),
)

const directorySequence = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, manage: boolean) {
  if (!manage || !(yield* sql`SELECT 1 FROM pragma_table_info('thread_events') LIMIT 1`).length) {
    return sql`0`
  }

  return sql`(SELECT COALESCE(MAX(sequence), 0) FROM thread_events WHERE thread_id = threads.id)`
})

export const directoryRows = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  ids: Statement.Fragment,
  { shared, manage }: { readonly shared: boolean; readonly manage: boolean },
) {
  const sequence = yield* directorySequence(sql, manage)

  return yield* sql`
    SELECT id, cwd AS location, read_sequence AS readSequence, read_only AS readOnly,
      pinned_at AS pinnedAt,
      ${manage ? sql`lifecycle` : sql`NULL`} AS lifecycle, ${sequence} AS sequence,
      ${shared ? sql`title` : sql`NULL`} AS title, json_extract(thread_group, '$.id') AS groupId
    FROM threads WHERE id IN (${ids}) ORDER BY id
  `.pipe(Effect.flatMap(decodeDirectory))
})
