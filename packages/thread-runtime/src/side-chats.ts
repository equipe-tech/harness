import { CaptainRole } from '@harness/contracts/captain'
import { ThreadId } from '@harness/contracts/ids'
import { SideChatAccess } from '@harness/contracts/side-chat'
import type { ThreadSettings } from '@harness/contracts/thread-settings'
import { Data, Effect, Schema } from 'effect'
import { SqlSchema } from 'effect/sql'
import type { SqlClient } from 'effect/sql'

import { onFindError, onUpdateError, ThreadCatalogError } from './thread-catalog-error.ts'
import { topPosition } from './thread-positions.ts'

export class SideChatRefused extends Data.TaggedError('SideChatRefused')<{
  readonly reason:
    | 'ParentMissing'
    | 'ParentArchived'
    | 'ParentHasCoordinator'
    | 'IdConflict'
    | 'CaptainReadOnly'
}> {}

type NewSideChat = {
  readonly id: ThreadId
  readonly parent: ThreadId
  readonly through: number
  readonly access: SideChatAccess
  readonly settings: ThreadSettings
  readonly account: string | null
}

const columns = {
  side_access: 'TEXT',
  side_finished_at: 'INTEGER',
  inherited_from: 'TEXT',
  inherited_through: 'INTEGER',
}

export const migrateSideChats = (sql: SqlClient.SqlClient, named: (column: string) => boolean) =>
  Effect.gen(function* () {
    for (const [name, type] of Object.entries(columns)) {
      if (!named(name)) {
        yield* sql`ALTER TABLE threads ADD COLUMN ${sql.literal(`${name} ${type}`)}`
      }
    }

    yield* sql`CREATE INDEX IF NOT EXISTS threads_inherited_from ON threads (inherited_from) WHERE inherited_from IS NOT NULL`
  })

const Relation = Schema.Struct({
  captain: Schema.NullOr(CaptainRole),
  coordinator: Schema.NullOr(ThreadId),
  inheritedFrom: Schema.NullOr(ThreadId),
  archivedAt: Schema.NullOr(Schema.Natural),
})

const Listed = Schema.Struct({
  id: ThreadId,
  access: SideChatAccess,
  finishedAt: Schema.NullOr(Schema.Natural),
})

const inheritorsOf = (sql: SqlClient.SqlClient, id: string) => sql`
  SELECT id, inherited_through AS through FROM threads
  WHERE inherited_from = ${id} AND coordinator IS NOT ${id} ORDER BY id
`

const Inheritor = Schema.Struct({ id: ThreadId, through: Schema.Natural })

export const directInheritors = (sql: SqlClient.SqlClient) =>
  SqlSchema.findAll({
    Request: ThreadId,
    Result: Inheritor,
    execute: (id) => inheritorsOf(sql, id),
  })

export const unsummarizedInheritors = (sql: SqlClient.SqlClient) => {
  const inheritors = directInheritors(sql)

  return Effect.fnUntraced(function* (id: ThreadId) {
    const found = yield* inheritors(id)

    if (found.length === 0) {
      return []
    }

    const history = yield* sql`SELECT 1 FROM pragma_table_info('thread_events') LIMIT 1`

    if (history.length === 0) {
      return found.map((thread) => thread.id)
    }

    const reading: Array<ThreadId> = []

    for (const thread of found) {
      const summarized = yield* sql`
        SELECT 1 FROM thread_events WHERE thread_id = ${thread.id}
          AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag') = 'InheritedHistoryCompacted'
            AND json_extract(payload, '$.firstKept') > ${thread.through} END
        LIMIT 1
      `

      if (summarized.length === 0) {
        reading.push(thread.id)
      }
    }

    return reading
  })
}

const changed = (rows: ReadonlyArray<unknown>) => rows.length > 0

export const storedSideChats = (sql: SqlClient.SqlClient) => {
  const relation = SqlSchema.findOneOption({
    Request: ThreadId,
    Result: Relation,
    execute: (id) =>
      sql`SELECT captain, coordinator, inherited_from AS inheritedFrom, archived_at AS archivedAt FROM threads WHERE id = ${id}`,
  })

  const listed = SqlSchema.findAll({
    Request: ThreadId,
    Result: Listed,
    execute: (parent) => sql`
      SELECT t.id, CASE WHEN p.captain IS NOT NULL THEN 'ReadOnly' ELSE t.side_access END AS access,
        t.side_finished_at AS finishedAt FROM threads t JOIN threads p ON p.id = t.coordinator
      WHERE t.coordinator = ${parent} AND t.side_access IS NOT NULL ORDER BY t.id
    `,
  })

  const unsummarized = unsummarizedInheritors(sql)

  const unsent = Effect.gen(function* () {
    const history = yield* sql`SELECT 1 FROM pragma_table_info('thread_events') LIMIT 1`

    const rows = yield* sql<{ readonly id: ThreadId }>`
      SELECT id FROM threads WHERE side_access IS NOT NULL
        AND ${history.length === 0 ? sql`1` : sql`NOT EXISTS (SELECT 1 FROM thread_events WHERE thread_id = threads.id)`}
      ORDER BY id
    `

    return rows.map(({ id }) => id)
  })

  const insert = ({ id, parent, through, access, settings, account }: NewSideChat) => sql`
    INSERT INTO threads (id, cwd, project, system_prompt, model, thinking, speed, account,
      coordinator, side_access, inherited_from, inherited_through, position)
    SELECT ${id}, cwd, project, system_prompt, ${settings.model}, ${settings.thinking},
      ${settings.speed}, ${account}, id, ${access}, id, ${through}, ${sql.literal(topPosition)}
    FROM threads WHERE id = ${parent} AND coordinator IS NULL
      AND NOT EXISTS (SELECT 1 FROM thread_starts WHERE id = ${id})
      AND NOT EXISTS (SELECT 1 FROM agent_thread_starts WHERE id = ${id})
      AND NOT EXISTS (SELECT 1 FROM threads WHERE inherited_from = ${id})
    ON CONFLICT (id) DO NOTHING
    RETURNING id
  `

  const create = Effect.fnUntraced(
    function* (request: NewSideChat) {
      const existing = yield* relation(request.id)

      if (existing._tag === 'Some') {
        return existing.value.inheritedFrom === request.parent
          ? { created: false }
          : yield* new SideChatRefused({ reason: 'IdConflict' })
      }

      const parent = yield* relation(request.parent)

      if (parent._tag === 'None') {
        return yield* new SideChatRefused({ reason: 'ParentMissing' })
      }

      if (parent.value.coordinator !== null) {
        return yield* new SideChatRefused({ reason: 'ParentHasCoordinator' })
      }

      if (parent.value.archivedAt !== null) {
        return yield* new SideChatRefused({ reason: 'ParentArchived' })
      }

      if (parent.value.captain !== null && request.access === 'Edits') {
        return yield* new SideChatRefused({ reason: 'CaptainReadOnly' })
      }

      return changed(yield* insert(request))
        ? { created: true }
        : yield* new SideChatRefused({ reason: 'IdConflict' })
    },
    sql.withTransaction,
    Effect.mapError((cause) =>
      cause._tag === 'SideChatRefused'
        ? cause
        : new ThreadCatalogError({ operation: 'create', cause }),
    ),
  )

  return {
    create,
    finish: (id: ThreadId, at: number) =>
      sql`
        UPDATE threads SET side_finished_at = ${at}
        WHERE id = ${id} AND side_access IS NOT NULL RETURNING id
      `.pipe(Effect.map(changed), Effect.mapError(onUpdateError)),
    reopen: (id: ThreadId) =>
      sql`
        UPDATE threads SET side_finished_at = NULL
        WHERE id = ${id} AND side_access IS NOT NULL RETURNING id
      `.pipe(Effect.map(changed), Effect.mapError(onUpdateError)),
    setAccess: (id: ThreadId, access: SideChatAccess) =>
      sql`
        UPDATE threads SET side_access = ${access}
        WHERE id = ${id} AND side_access IS NOT NULL AND (${access} = 'ReadOnly' OR NOT EXISTS (
          SELECT 1 FROM threads p WHERE p.id = threads.coordinator AND p.captain IS NOT NULL
        )) RETURNING id
      `.pipe(Effect.map(changed), Effect.mapError(onUpdateError)),
    openAsThread: (id: ThreadId) =>
      sql`
        UPDATE threads SET coordinator = NULL, side_access = NULL, side_finished_at = NULL,
          position = ${sql.literal(topPosition)}
        WHERE id = ${id} AND side_access IS NOT NULL RETURNING id
      `.pipe(Effect.map(changed), Effect.mapError(onUpdateError)),
    unsent: unsent.pipe(Effect.mapError(onFindError)),
    list: (parent: ThreadId) => listed(parent).pipe(Effect.mapError(onFindError)),
    unsummarizedInheritors: (id: ThreadId) => unsummarized(id).pipe(Effect.mapError(onFindError)),
  }
}

export type SideChats = ReturnType<typeof storedSideChats>
