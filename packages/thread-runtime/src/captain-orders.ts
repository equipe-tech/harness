import { StandingOrders as OrdersService } from '@harness/agent-loop/standing-orders'
import { threadDatabaseReader, threadDatabaseWriter } from '@harness/agent-loop/thread-database'
import { lifecycleEvent, ThreadStoreError } from '@harness/agent-loop/thread-store'
import type { StandingOrders } from '@harness/contracts/captain'
import type { RunId, ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Clock, Effect, Layer } from 'effect'
import { SqlClient } from 'effect/sql'

import { onUpdateError } from './thread-catalog-error.ts'
import { migrateThreadCatalog } from './thread-catalog-schema.ts'

export const storedStandingOrders = (
  sql: SqlClient.SqlClient,
  hasProject: (project: string) => Effect.Effect<boolean, unknown>,
) => {
  const listed = (project: string) =>
    hasProject(project).pipe(
      Effect.filterOrFail(Boolean, () => new WorkspaceError({ reason: 'NotFound' })),
    )

  const get = Effect.fnUntraced(function* (project: string) {
    yield* listed(project)

    const [saved] =
      yield* sql<StandingOrders>`SELECT text, revision FROM standing_orders WHERE project = ${project}`

    return saved ?? { text: '', revision: 0 }
  })

  const mapError = Effect.mapError((error: unknown) =>
    error instanceof WorkspaceError ? error : onUpdateError(error),
  )

  return {
    get: (project: string) => sql.withTransaction(get(project)).pipe(mapError),
    save: (project: string, orders: StandingOrders) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const current = yield* get(project)

            if (current.revision !== orders.revision) {
              return yield* new WorkspaceError({ reason: 'StandingOrdersChanged' })
            }

            const revision = current.revision + 1
            const savedAt = yield* Clock.currentTimeMillis

            yield* sql`
          INSERT INTO standing_orders (project, text, revision, saved_at)
          VALUES (${project}, ${orders.text}, ${revision}, ${savedAt})
          ON CONFLICT (project) DO UPDATE SET text = excluded.text, revision = excluded.revision,
            saved_at = excluded.saved_at
        `

            return { text: orders.text, revision }
          }),
        )
        .pipe(mapError),
  }
}

const receivesOrders = (sql: SqlClient.SqlClient) => sql`
  source.coordinator IS NULL AND (source.captain IS NOT NULL OR source.from_captain = 1)
`

const ordersOwner = (sql: SqlClient.SqlClient) => sql`
  threads t JOIN threads source
    ON source.id = CASE WHEN t.side_access IS NOT NULL THEN t.coordinator ELSE t.id END
`

const pinnedOrders = (sql: SqlClient.SqlClient, threadId: ThreadId, runId: RunId) =>
  sql<{ readonly text: string | null }>`
    SELECT pin.text FROM ${ordersOwner(sql)}
    LEFT JOIN run_orders pin ON pin.thread_id = t.id AND pin.run_id = ${runId}
    WHERE t.id = ${threadId} AND ${receivesOrders(sql)}
  `

const pinOrders = (sql: SqlClient.SqlClient, threadId: ThreadId, runId: RunId) =>
  sql<{ readonly text: string }>`
    INSERT INTO run_orders (thread_id, run_id, text)
    SELECT t.id, ${runId}, CASE
      WHEN t.side_access IS NOT NULL THEN COALESCE(parent_pin.text, '')
      ELSE COALESCE(orders.text, '')
    END
    FROM ${ordersOwner(sql)}
    LEFT JOIN run_orders parent_pin ON t.side_access IS NOT NULL AND parent_pin.thread_id = t.inherited_from
      AND parent_pin.run_id = (
        SELECT json_extract(payload, '$.runId')
        FROM thread_events INDEXED BY thread_events_lifecycle
        WHERE thread_id = t.inherited_from AND sequence <= t.inherited_through
          AND ${lifecycleEvent(sql)} AND json_valid(payload)
        ORDER BY sequence DESC LIMIT 1
      )
    LEFT JOIN standing_orders orders ON orders.project = COALESCE(source.project, source.cwd)
      AND NOT EXISTS (SELECT 1 FROM projects WHERE path = orders.project AND removed_at IS NOT NULL)
    WHERE t.id = ${threadId} AND ${receivesOrders(sql)}
    ON CONFLICT (thread_id, run_id) DO UPDATE SET text = run_orders.text
    RETURNING text
  `

export const threadStandingOrders = (filename: string) =>
  Layer.effect(
    OrdersService,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient

      yield* migrateThreadCatalog(sql)

      return OrdersService.of({
        forRun: (threadId: ThreadId, runId: RunId) =>
          Effect.gen(function* () {
            const [saved] = yield* Effect.flatMap(SqlClient.SqlClient, (reader) =>
              pinnedOrders(reader, threadId, runId),
            ).pipe(Effect.provide(threadDatabaseReader(filename)))

            if (saved === undefined || saved.text !== null) {
              return saved?.text ?? undefined
            }

            const [pinned] = yield* pinOrders(sql, threadId, runId)

            return pinned?.text
          }).pipe(Effect.mapError((cause) => new ThreadStoreError({ operation: 'read', cause }))),
      })
    }),
  ).pipe(Layer.provide(threadDatabaseWriter(filename)))
