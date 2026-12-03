import { SqliteClient } from '@effect/sql-sqlite-bun'
import { ThreadId } from '@harness/contracts/ids'
import { ThreadEventData, ThreadSequence } from '@harness/contracts/thread-event'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Context, Data, Effect, Layer, Schema } from 'effect'
import { SqlClient, SqlSchema } from 'effect/sql'

export class ThreadStoreError extends Data.TaggedError('ThreadStoreError')<{
  readonly operation: 'open' | 'append' | 'read'
  readonly cause: unknown
}> {}

const EventPayload = Schema.fromJsonString(ThreadEventData)
const EventRow = Schema.Struct({ sequence: ThreadSequence, payload: EventPayload })

export class ThreadStore extends Context.Service<
  ThreadStore,
  {
    readonly append: (
      threadId: ThreadId,
      event: ThreadEventData,
    ) => Effect.Effect<ThreadEvent, ThreadStoreError>
    readonly read: (
      threadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<ThreadEvent>, ThreadStoreError>
  }
>()('@harness/agent-loop/ThreadStore') {
  static readonly sqlite = (filename: string) => sqliteStore(filename)
}

const sqliteStore = (filename: string) =>
  Layer.effect(
    ThreadStore,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient

      yield* sql`
    CREATE TABLE IF NOT EXISTS thread_events (
      thread_id TEXT NOT NULL,
      sequence INTEGER NOT NULL CHECK (sequence > 0),
      payload TEXT NOT NULL,
      PRIMARY KEY (thread_id, sequence)
    ) WITHOUT ROWID
  `

      const insert = SqlSchema.findOne({
        Request: Schema.Struct({ threadId: ThreadId, payload: EventPayload }),
        Result: Schema.Struct({ sequence: ThreadSequence }),
        execute: ({ threadId, payload }) => sql`
      INSERT INTO thread_events (thread_id, sequence, payload)
      SELECT ${threadId}, COALESCE(MAX(sequence), 0) + 1, ${payload}
      FROM thread_events WHERE thread_id = ${threadId}
      RETURNING sequence
    `,
      })

      const select = SqlSchema.findAll({
        Request: ThreadId,
        Result: EventRow,
        execute: (threadId) => sql`
      SELECT sequence, payload FROM thread_events WHERE thread_id = ${threadId} ORDER BY sequence
    `,
      })

      return ThreadStore.of({
        append: (threadId, event) =>
          sql.withTransaction(insert({ threadId, payload: event })).pipe(
            Effect.map(({ sequence }) => ({ ...event, sequence })),
            Effect.mapError((cause) => new ThreadStoreError({ operation: 'append', cause })),
          ),
        read: (threadId) =>
          select(threadId).pipe(
            Effect.map((rows) => rows.map(({ sequence, payload }) => ({ ...payload, sequence }))),
            Effect.mapError((cause) => new ThreadStoreError({ operation: 'read', cause })),
          ),
      })
    }),
  ).pipe(
    Layer.provide(SqliteClient.layer({ filename })),
    Layer.catch((error) =>
      Layer.effect(
        ThreadStore,
        Effect.fail(new ThreadStoreError({ operation: 'open', cause: error })),
      ),
    ),
  )
