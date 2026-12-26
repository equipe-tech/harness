import { batchThreadLookup, threadDatabaseReader } from '@harness/agent-loop/thread-database'
import { ThreadId } from '@harness/contracts/ids'
import { Effect, Schema } from 'effect'
import { SqlClient, SqlSchema } from 'effect/sql'

import { StoredThread } from './thread-placement.ts'

const SavedThread = Schema.Struct({
  ...StoredThread.fields,
  coordinator: Schema.NullOr(ThreadId),
  project: Schema.NullOr(Schema.NonEmptyString),
  archivedAt: Schema.NullOr(Schema.Natural),
  readOnly: Schema.BooleanFromBit.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))),
}).pipe(
  Schema.encodeKeys({
    systemPrompt: 'system_prompt',
    archivedAt: 'archived_at',
    readOnly: 'read_only',
  }),
)

export type SavedThread = typeof SavedThread.Type

export const findStoredThread = (sql: SqlClient.SqlClient) =>
  SqlSchema.findOneOption({
    Request: ThreadId,
    Result: SavedThread,
    execute: (id) => sql`SELECT * FROM threads WHERE id = ${id}`,
  })

export const readStoredThread = (filename: string, id: ThreadId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient

    return yield* findStoredThread(sql)(id).pipe(batchThreadLookup)
  }).pipe(Effect.provide(threadDatabaseReader(filename)))
