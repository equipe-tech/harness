import { batchThreadLookup, threadDatabaseReader } from '@harness/agent-loop/thread-database'
import { CaptainRole } from '@harness/contracts/captain'
import { ThreadId } from '@harness/contracts/ids'
import { SideChatAccess } from '@harness/contracts/side-chat'
import { Effect, Option, Predicate, Schema } from 'effect'
import { SqlClient, SqlError, SqlSchema } from 'effect/sql'

import { StoredThread } from './thread-placement.ts'

const SavedRow = Schema.Struct({
  ...StoredThread.fields,
  coordinator: Schema.NullOr(ThreadId),
  project: Schema.NullOr(Schema.NonEmptyString),
  archivedAt: Schema.NullOr(Schema.Natural),
  readOnly: Schema.BooleanFromBit.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))),
  captain: Schema.NullOr(CaptainRole).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  parentCaptain: Schema.NullOr(CaptainRole).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
  ),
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
}).pipe(
  Schema.encodeKeys({
    systemPrompt: 'system_prompt',
    archivedAt: 'archived_at',
    readOnly: 'read_only',
    sideAccess: 'side_access',
    sideFinishedAt: 'side_finished_at',
    inheritedFrom: 'inherited_from',
    inheritedThrough: 'inherited_through',
  }),
)

const savedThread = ({
  sideAccess,
  sideFinishedAt,
  parentCaptain,
  inheritedFrom,
  inheritedThrough,
  ...thread
}: typeof SavedRow.Type) => ({
  ...thread,
  sideChat:
    sideAccess === null
      ? null
      : {
          access: parentCaptain ? ('ReadOnly' as const) : sideAccess,
          finishedAt: sideFinishedAt,
          captain: parentCaptain,
        },
  inherited:
    inheritedFrom === null || inheritedThrough === null
      ? null
      : { from: inheritedFrom, through: inheritedThrough },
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
    execute: (id) =>
      sql`
        SELECT t.*, parent.captain AS parentCaptain
        FROM threads t LEFT JOIN threads parent ON parent.id = t.coordinator WHERE t.id = ${id}
      `.pipe(
        Effect.catchIf(
          (error) =>
            SqlError.isSqlError(error) &&
            Predicate.hasProperty(error.reason.cause, 'message') &&
            typeof error.reason.cause.message === 'string' &&
            error.reason.cause.message.includes('no such column: parent.captain'),
          () => sql`SELECT * FROM threads WHERE id = ${id}`,
        ),
      ),
  })

  return (id: ThreadId) => Effect.map(find(id), Option.map(savedThread))
}

export const readStoredThread = (filename: string, id: ThreadId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient

    return yield* findStoredThread(sql)(id).pipe(batchThreadLookup)
  }).pipe(Effect.provide(threadDatabaseReader(filename)))
