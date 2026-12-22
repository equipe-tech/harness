import { threadDatabaseReader } from '@harness/agent-loop/thread-database'
import { inaccessible, referencesInRun } from '@harness/agent-loop/thread-store'
import { ThreadId } from '@harness/contracts/ids'
import type { RunId } from '@harness/contracts/ids'
import { ThreadReferences } from '@harness/tools/work-tools'
import { Effect, Layer, Schema } from 'effect'
import { SqlClient } from 'effect/sql'

import { memoryOwner } from './memory-views.ts'

type Owner = NonNullable<Effect.Success<ReturnType<typeof memoryOwner>>>

const shared = (owner: Owner) => owner.enabled && owner.history !== 'Private'

const authorize = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  caller: ThreadId,
  source: ThreadId,
  run?: RunId,
) {
  const owner = yield* memoryOwner(sql, caller)

  if (!owner || source === owner.coordinator) {
    return yield* inaccessible()
  }

  const [thread] = yield* sql`
    SELECT 1 FROM threads WHERE id=${source} AND coordinator IS NULL AND archived_at IS NULL
      AND COALESCE(project,cwd)=${owner.project}`

  if (!thread) {
    return yield* inaccessible()
  }

  if (shared(owner)) {
    return owner.history === 'All' ? ('all' as const) : ('user' as const)
  }

  if (
    run &&
    caller === owner.coordinator &&
    (yield* referencesInRun(sql, caller, run, source)).length
  ) {
    return 'user' as const
  }

  return yield* inaccessible()
})

const sessions = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      thread: ThreadId,
      at: Schema.Natural,
      title: Schema.NullOr(Schema.String),
    }),
  ),
)

const listSessions = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  caller: ThreadId,
  limit: number,
  before?: { readonly at: number; readonly thread: ThreadId },
) {
  const owner = yield* memoryOwner(sql, caller)

  if (!owner || !shared(owner)) {
    return yield* inaccessible()
  }

  const prior = before ? sql`(at,thread)<(${before.at},${before.thread})` : sql`1`
  const title = owner.history === 'All' ? sql`substr(title,1,160)` : sql`NULL`

  return yield* sessions(
    yield* sql`WITH visible AS MATERIALIZED (
    SELECT id AS thread,${title} AS title,
      COALESCE((SELECT recorded_at FROM thread_events WHERE thread_id=t.id ORDER BY sequence DESC LIMIT 1),0) AS at
    FROM threads t WHERE coordinator IS NULL AND id<>${owner.coordinator}
      AND COALESCE(project,cwd)=${owner.project} AND archived_at IS NULL
  ) SELECT thread,title,at FROM visible WHERE ${prior} ORDER BY at DESC,thread DESC LIMIT ${limit}`,
  )
})

export const threadReferences = (filename: string) =>
  Layer.succeed(ThreadReferences, {
    access: (caller, run) => (sql, source) =>
      authorize(sql, caller, source, run).pipe(Effect.mapError(inaccessible)),
    list: (caller, limit, before) =>
      Effect.flatMap(SqlClient.SqlClient, (sql) =>
        sql.withTransaction(listSessions(sql, caller, limit, before)),
      ).pipe(Effect.provide(threadDatabaseReader(filename)), Effect.mapError(inaccessible)),
  })
