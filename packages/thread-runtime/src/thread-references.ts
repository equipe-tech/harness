import { threadDatabaseReader } from '@harness/agent-loop/thread-database'
import { inaccessible, referencesInRun } from '@harness/agent-loop/thread-store'
import type { LogAccess } from '@harness/agent-loop/thread-store'
import { ThreadId } from '@harness/contracts/ids'
import type { RunId } from '@harness/contracts/ids'
import { ThreadReferences } from '@harness/tools/work-tools'
import { Effect, Layer, Schema } from 'effect'
import { SqlClient } from 'effect/sql'

import { memoryOwner } from './memory-views.ts'

type Owner = NonNullable<Effect.Success<ReturnType<typeof memoryOwner>>>

const shared = (owner: Owner) => owner.enabled && owner.history !== 'Private'

const referenceScope = (caller: ThreadId, run?: RunId, group?: string) => {
  let acceptedGroup = false

  const check = Effect.fnUntraced(function* (
    sql: SqlClient.SqlClient,
    owner: Owner,
    memberGroup: string | null,
    source?: ThreadId,
  ) {
    if (!run || caller !== owner.coordinator) {
      return yield* inaccessible()
    }

    if (acceptedGroup) {
      return
    }

    const referenced = yield* referencesInRun(
      sql,
      caller,
      run,
      group ?? memberGroup,
      group === undefined ? source : undefined,
    )

    if (!referenced) {
      return yield* inaccessible()
    }

    acceptedGroup = group !== undefined
  })

  return { caller, run, group, check }
}

const readsSideChatPair = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  caller: ThreadId,
  source: ThreadId,
  run: RunId | undefined,
) {
  const [pair] = yield* sql<{ readonly parent: string }>`
    SELECT coordinator AS parent FROM threads
    WHERE side_access IS NOT NULL AND archived_at IS NULL
      AND ((id = ${caller} AND coordinator = ${source}) OR (id = ${source} AND coordinator = ${caller}))
  `

  if (!pair) {
    return false
  }

  return (
    pair.parent === source ||
    (run !== undefined && (yield* referencesInRun(sql, caller, run, null, source)))
  )
})

const visible = (sql: SqlClient.SqlClient, owner: Owner, group?: string) => sql`
  coordinator IS NULL AND id<>${owner.coordinator} AND archived_at IS NULL
  AND COALESCE(project,cwd)=${owner.project}
  AND ${group === undefined ? sql`1` : sql`json_valid(thread_group) AND json_extract(thread_group,'$.id')=${group}`}`

const projectGrant = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  source: ThreadId,
  { caller, group, check }: ReturnType<typeof referenceScope>,
) {
  const owner = yield* memoryOwner(sql, caller)

  if (!owner) {
    return yield* inaccessible()
  }

  const [thread] = yield* sql<{ readonly groupId: string | null }>`
    SELECT CASE WHEN json_valid(thread_group) THEN json_extract(thread_group,'$.id') END AS groupId
    FROM threads WHERE id=${source} AND ${visible(sql, owner, group)}`

  if (!thread) {
    return yield* inaccessible()
  }

  if (shared(owner)) {
    return owner.history === 'All' ? ('all' as const) : ('user' as const)
  }

  yield* check(sql, owner, thread.groupId, source)

  return 'user' as const
})

const inheritedThrough = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  caller: ThreadId,
  source: ThreadId,
) {
  const [link] = yield* sql<{ readonly through: number | null }>`
    WITH RECURSIVE inherited(id, through) AS (
      SELECT inherited_from, inherited_through FROM threads
      WHERE id = ${caller} AND archived_at IS NULL AND inherited_from IS NOT NULL
      UNION
      SELECT t.inherited_from, t.inherited_through FROM threads t JOIN inherited ON t.id = inherited.id
      WHERE t.inherited_from IS NOT NULL
    )
    SELECT MAX(through) AS through FROM inherited WHERE id = ${source}
  `

  return link?.through ?? undefined
})

const authorize = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  source: ThreadId,
  reference: ReturnType<typeof referenceScope>,
) {
  const { caller, run } = reference

  if (yield* readsSideChatPair(sql, caller, source, run)) {
    return 'all' as const
  }

  const through = yield* inheritedThrough(sql, caller, source)
  const granted = projectGrant(sql, source, reference)

  if (through === undefined) {
    return yield* granted
  }

  const later = yield* granted.pipe(Effect.catchTag('ToolFailure', () => Effect.succeed(undefined)))

  return later === 'all' ? later : { through, later }
})

const logAccess =
  (reference: ReturnType<typeof referenceScope>): LogAccess =>
  (sql, source) =>
    authorize(sql, source, reference).pipe(Effect.mapError(inaccessible))

const sessions = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      thread: ThreadId,
      at: Schema.Natural,
      title: Schema.NullOr(Schema.String),
    }),
  ),
)

const sessionTitle = (sql: SqlClient.SqlClient, owner: Owner) =>
  shared(owner) && owner.history === 'All' ? sql`substr(title,1,160)` : sql`NULL`

const listSessions = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  caller: ThreadId,
  limit: number,
  before?: { readonly at: number; readonly thread: ThreadId },
  scope?: { readonly group: string; readonly run: RunId },
) {
  const owner = yield* memoryOwner(sql, caller)

  if (!owner) {
    return yield* inaccessible()
  }

  const reference = scope ? referenceScope(caller, scope.run, scope.group) : referenceScope(caller)

  if (!shared(owner)) {
    if (!scope) {
      return yield* inaccessible()
    }

    yield* reference.check(sql, owner, scope.group)
  }

  const prior = before ? sql`(at,thread)<(${before.at},${before.thread})` : sql`1`
  const title = sessionTitle(sql, owner)
  const included = visible(sql, owner, reference.group)

  const result = yield* sessions(
    yield* sql`WITH visible AS MATERIALIZED (
    SELECT id AS thread,${title} AS title,
      COALESCE((SELECT recorded_at FROM thread_events WHERE thread_id=t.id ORDER BY sequence DESC LIMIT 1),0) AS at
    FROM threads t WHERE ${included}
  ) SELECT thread,title,at FROM visible WHERE ${prior} ORDER BY at DESC,thread DESC LIMIT ${limit}`,
  )

  if (
    scope &&
    !result.length &&
    !(yield* sql`SELECT 1 FROM threads WHERE ${included} LIMIT 1`).length
  ) {
    return yield* inaccessible()
  }

  return { members: result, access: logAccess(reference) }
})

export const threadReferences = (filename: string) =>
  Layer.succeed(ThreadReferences, {
    access: (caller, run) => logAccess(referenceScope(caller, run)),
    list: (caller, limit, before, scope) =>
      Effect.flatMap(SqlClient.SqlClient, (sql) =>
        sql.withTransaction(listSessions(sql, caller, limit, before, scope)),
      ).pipe(Effect.provide(threadDatabaseReader(filename)), Effect.mapError(inaccessible)),
  })
