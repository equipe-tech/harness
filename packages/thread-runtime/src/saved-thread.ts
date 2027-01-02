import { batchThreadLookup, threadDatabaseReader } from '@harness/agent-loop/thread-database'
import { ThreadId } from '@harness/contracts/ids'
import { SideChatAccess } from '@harness/contracts/side-chat'
import { Effect, Option, Schema } from 'effect'
import { SqlClient, SqlSchema } from 'effect/sql'

import { StoredThread } from './thread-placement.ts'

const SavedRow = Schema.Struct({
  ...StoredThread.fields,
  coordinator: Schema.NullOr(ThreadId),
  project: Schema.NullOr(Schema.NonEmptyString),
  archivedAt: Schema.NullOr(Schema.Natural),
  readOnly: Schema.BooleanFromBit.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))),
  sideAccess: Schema.NullOr(SideChatAccess).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
  ),
  sideFinishedAt: Schema.NullOr(Schema.Natural).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
  ),
  inheritedFrom: Schema.NullOr(ThreadId).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  inheritedThrough: Schema.NullOr(Schema.Natural).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
  ),
  forkTitle: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
}).pipe(
  Schema.encodeKeys({
    systemPrompt: 'system_prompt',
    archivedAt: 'archived_at',
    readOnly: 'read_only',
    sideAccess: 'side_access',
    sideFinishedAt: 'side_finished_at',
    inheritedFrom: 'inherited_from',
    inheritedThrough: 'inherited_through',
    forkTitle: 'fork_title',
  }),
)

const savedThread = ({
  sideAccess,
  sideFinishedAt,
  inheritedFrom,
  inheritedThrough,
  forkTitle,
  ...thread
}: typeof SavedRow.Type) => ({
  ...thread,
  sideChat: sideAccess === null ? null : { access: sideAccess, finishedAt: sideFinishedAt },
  inherited:
    inheritedFrom === null || inheritedThrough === null
      ? null
      : {
          from: inheritedFrom,
          through: inheritedThrough,
          ...(forkTitle !== null && { forked: true as const }),
        },
})

export type SavedThread = ReturnType<typeof savedThread>

export const isWorker = ({
  coordinator,
  sideChat,
}: Pick<SavedThread, 'coordinator' | 'sideChat'>) => coordinator !== null && sideChat === null

export const findStoredThread = (sql: SqlClient.SqlClient) => {
  const find = SqlSchema.findOneOption({
    Request: ThreadId,
    Result: SavedRow,
    execute: (id) => sql`SELECT * FROM threads WHERE id = ${id}`,
  })

  return (id: ThreadId) => Effect.map(find(id), Option.map(savedThread))
}

export const readStoredThread = (filename: string, id: ThreadId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient

    return yield* findStoredThread(sql)(id).pipe(batchThreadLookup)
  }).pipe(Effect.provide(threadDatabaseReader(filename)))
