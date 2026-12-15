import { InputId, ThreadId } from '@harness/contracts/ids'
import { CreateThread, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Clock, Effect, Option, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'
import { SqlSchema } from 'effect/sql'

import type { storedProjects } from './saved-projects.ts'
import { onFindError, onUpdateError } from './thread-catalog-error.ts'

const Start = Schema.Struct({ id: ThreadId, request: Schema.fromJsonString(CreateThread) })
const sameRequest = Schema.toEquivalence(CreateThread)

export const storedThreadStarts = (
  sql: SqlClient.SqlClient,
  projects: ReturnType<typeof storedProjects>['list'],
) => {
  const find = SqlSchema.findOneOption({
    Request: InputId,
    Result: Schema.Struct({
      ...Start.fields,
      failure: Schema.NullOr(WorkspaceError.fields.reason),
    }),
    execute: (origin) =>
      sql`SELECT id, request, failure FROM thread_starts WHERE origin_input = ${origin}`,
  })

  const unfinished = SqlSchema.findAll({
    Request: Schema.Void,
    Result: Start,
    execute: () =>
      sql`SELECT id, request FROM thread_starts WHERE failure IS NULL ORDER BY started_at`,
  })

  const reserve = Effect.fnUntraced(
    function* (request: CreateThread) {
      const existing = yield* find(request.inputId)

      if (Option.isSome(existing)) {
        const { id, failure } = existing.value

        if (!sameRequest(existing.value.request, request)) {
          return { _tag: 'Conflict' as const, id }
        }

        if (failure === null) {
          return { _tag: 'Pending' as const, id }
        }

        yield* sql`UPDATE thread_starts SET failure = NULL, revision = revision + 1 WHERE id = ${id}`

        return { _tag: 'Start' as const, id }
      }

      const [saved] = yield* sql<{ readonly id: ThreadId }>`
        SELECT id FROM threads WHERE origin_input = ${request.inputId}
      `

      if (saved) {
        return { _tag: 'Saved' as const, id: saved.id }
      }

      if (!(yield* projects).some(({ path }) => path === request.project)) {
        return { _tag: 'NotFound' as const }
      }

      const id = ThreadId.make(crypto.randomUUID())
      const at = yield* Clock.currentTimeMillis

      yield* sql`
        INSERT INTO thread_starts (id, origin_input, request, started_at)
        VALUES (${id}, ${request.inputId}, ${JSON.stringify(request)}, ${at})
      `

      return { _tag: 'Start' as const, id }
    },
    sql.withTransaction,
    Effect.mapError(onUpdateError),
  )

  return {
    reserve,
    sameRequest,
    unfinished: unfinished(undefined).pipe(Effect.mapError(onFindError)),
    settle: (id: ThreadId, failure: WorkspaceError['reason'] | null) =>
      (failure === null
        ? sql`DELETE FROM thread_starts WHERE id = ${id}`
        : sql`UPDATE thread_starts SET failure = ${failure} WHERE id = ${id}`
      ).pipe(Effect.asVoid, Effect.mapError(onUpdateError)),
    includes: (id: ThreadId) =>
      sql`SELECT 1 FROM thread_starts WHERE id = ${id}`.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.mapError(onFindError),
      ),
    hasOrigin: (origin: InputId) =>
      find(origin).pipe(Effect.map(Option.isSome), Effect.mapError(onFindError)),
  }
}
