import { ThreadId } from '@harness/contracts/ids'
import { Data, Effect, Schema } from 'effect'
import { SqlSchema } from 'effect/sql'
import type { SqlClient } from 'effect/sql'

import { ThreadCatalogError } from './thread-catalog-error.ts'
import { topPosition } from './thread-positions.ts'

class ThreadForkRefused extends Data.TaggedError('ThreadForkRefused')<{
  readonly reason: 'ThreadUnavailable' | 'IdConflict'
}> {}

type NewThreadFork = {
  readonly id: ThreadId
  readonly thread: ThreadId
  readonly from: ThreadId
  readonly through: number
  readonly title: string
}

const Fork = Schema.Struct({
  from: Schema.NullOr(ThreadId),
  through: Schema.NullOr(Schema.Natural),
  title: Schema.NullOr(Schema.String),
})

export const storedThreadForks = (sql: SqlClient.SqlClient) => {
  const saved = SqlSchema.findOneOption({
    Request: ThreadId,
    Result: Fork,
    execute: (id) => sql`
      SELECT inherited_from AS "from", inherited_through AS through, fork_title AS title
      FROM threads WHERE id = ${id}
    `,
  })

  const insert = ({ id, thread, from, through, title }: NewThreadFork) => sql`
    INSERT INTO threads (id, cwd, project, system_prompt, model, thinking, speed, account,
      thread_group, inherited_from, inherited_through, fork_title, position)
    SELECT ${id}, cwd, project, system_prompt, model, thinking, speed, account,
      thread_group, ${from}, ${through}, ${title}, ${sql.literal(topPosition)}
    FROM threads WHERE id = ${thread} AND coordinator IS NULL AND archived_at IS NULL
      AND EXISTS (SELECT 1 FROM threads WHERE id = ${from})
    RETURNING id
  `

  const reserved = (id: ThreadId) => sql`
    SELECT 1 WHERE EXISTS (SELECT 1 FROM thread_starts WHERE id = ${id})
      OR EXISTS (SELECT 1 FROM agent_thread_starts WHERE id = ${id})
      OR EXISTS (SELECT 1 FROM threads WHERE inherited_from = ${id})
  `

  return {
    create: Effect.fnUntraced(
      function* (request: NewThreadFork) {
        const existing = yield* saved(request.id)

        if (existing._tag === 'Some') {
          const { from, through, title } = existing.value

          return title !== null && from === request.from && through === request.through
            ? { created: false }
            : yield* new ThreadForkRefused({ reason: 'IdConflict' })
        }

        if ((yield* reserved(request.id)).length > 0) {
          return yield* new ThreadForkRefused({ reason: 'IdConflict' })
        }

        return (yield* insert(request)).length > 0
          ? { created: true }
          : yield* new ThreadForkRefused({ reason: 'ThreadUnavailable' })
      },
      sql.withTransaction,
      Effect.mapError((cause) =>
        cause._tag === 'ThreadForkRefused'
          ? cause
          : new ThreadCatalogError({ operation: 'create', cause }),
      ),
    ),
  }
}
