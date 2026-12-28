import { releaseThreadWaits } from '@harness/agent-loop/background-waits'
import type { ToolOutputSpill } from '@harness/agent-loop/tool-output'
import { ThreadId } from '@harness/contracts/ids'
import { WorktreeLoss } from '@harness/contracts/workspace-rpc'
import { Data, Effect, Schema } from 'effect'
import { SqlSchema } from 'effect/sql'
import type { SqlClient } from 'effect/sql'

import { directInheritors, unsummarizedInheritors } from './side-chats.ts'
import { onFindError, onUpdateError } from './thread-catalog-error.ts'
import { storedThreadSettings } from './thread-settings.ts'

export class ThreadDeletionChanged extends Data.TaggedError('ThreadDeletionChanged') {}

class ThreadInheritorOpenRun extends Data.TaggedError('ThreadInheritorOpenRun') {}

const SavedDiscard = Schema.Struct({
  path: Schema.NonEmptyString,
  project: Schema.NonEmptyString,
  losses: Schema.fromJsonString(Schema.Array(WorktreeLoss)),
  revision: Schema.NullOr(Schema.NonEmptyString),
})

export type PendingDiscard = typeof SavedDiscard.Type

const Member = Schema.Struct({ id: ThreadId, sequence: Schema.Natural })

const sameMembers = Schema.toEquivalence(Schema.Array(Member))

export const storedThreadDeletions = (
  sql: SqlClient.SqlClient,
  purge: ToolOutputSpill['Service']['purge'],
) => {
  const { ensureEditable, hasEvents, readRun } = storedThreadSettings(sql)
  const inheritors = directInheritors(sql)
  const unsummarized = unsummarizedInheritors(sql)

  const ensureInheritorsIdle = Effect.fnUntraced(function* (id: ThreadId) {
    for (const reader of yield* inheritors(id)) {
      const { runId, failure } = yield* readRun(reader.id)

      if (runId !== undefined && failure === undefined) {
        return yield* new ThreadInheritorOpenRun()
      }
    }
  })

  const ensureReadable = Effect.fnUntraced(function* (id: ThreadId) {
    yield* ensureInheritorsIdle(id)

    if ((yield* unsummarized(id)).length > 0) {
      return yield* new ThreadDeletionChanged()
    }
  })

  const pendingDiscards = SqlSchema.findAll({
    Request: Schema.Void,
    Result: SavedDiscard,
    execute: () =>
      sql`SELECT path, project, losses, revision FROM discarded_worktrees ORDER BY path`,
  })

  const snapshot = SqlSchema.findAll({
    Request: ThreadId,
    Result: Member,
    execute: (id) =>
      Effect.gen(function* () {
        const latest = (yield* hasEvents)
          ? sql`(SELECT MAX(sequence) FROM thread_events WHERE thread_id = threads.id)`
          : sql`0`

        return yield* sql`
          SELECT id, COALESCE(${latest}, 0) AS sequence FROM threads
          WHERE id = ${id} OR coordinator = ${id} ORDER BY id
        `
      }),
  })

  return {
    ensureInheritorsIdle: (id: ThreadId) =>
      ensureInheritorsIdle(id).pipe(
        Effect.mapError((cause) =>
          cause._tag === 'ThreadInheritorOpenRun' ? cause : onFindError(cause),
        ),
      ),
    snapshot: (id: ThreadId) => snapshot(id).pipe(Effect.mapError(onFindError)),
    failedStart: (id: ThreadId) =>
      sql`SELECT 1 FROM thread_starts WHERE id = ${id} AND failure IS NOT NULL`.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.mapError(onFindError),
      ),
    remove: (
      id: ThreadId,
      confirmed: ReadonlyArray<typeof Member.Type>,
      discard: PendingDiscard | null,
    ) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const current = yield* snapshot(id)

            if (!sameMembers(current, confirmed)) {
              return yield* new ThreadDeletionChanged()
            }

            const failed = yield* sql`
              DELETE FROM thread_starts WHERE id = ${id} AND failure IS NOT NULL RETURNING id
            `

            if (current.length === 0) {
              if (failed.length === 0 || discard !== null) {
                return yield* new ThreadDeletionChanged()
              }

              yield* purge(id)

              return [id]
            }

            const removed = current.map((member) => member.id)

            yield* Effect.forEach(removed, ensureEditable, { discard: true })

            yield* ensureReadable(id)

            if (current.some((member) => member.sequence > 0)) {
              yield* sql`DELETE FROM thread_events WHERE thread_id IN ${sql.in(removed)}`
            }

            if (discard !== null) {
              yield* sql`
                INSERT INTO discarded_worktrees (path, project, losses, revision)
                VALUES (${discard.path}, ${discard.project}, ${JSON.stringify(discard.losses)}, ${discard.revision})
                ON CONFLICT (path) DO UPDATE SET project = excluded.project,
                  losses = excluded.losses, revision = excluded.revision
              `
            }

            yield* sql`DELETE FROM threads WHERE id = ${id} OR coordinator = ${id}`

            yield* releaseThreadWaits(sql, removed)

            yield* Effect.forEach(removed, purge, { discard: true })

            return removed
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            cause._tag === 'ThreadSettingsOpenRun' ||
            cause._tag === 'ThreadInheritorOpenRun' ||
            cause._tag === 'ThreadDeletionChanged'
              ? cause
              : onUpdateError(cause),
          ),
        ),
    pendingDiscards: pendingDiscards(undefined).pipe(Effect.mapError(onFindError)),
    forgetDiscard: (path: string) =>
      sql`DELETE FROM discarded_worktrees WHERE path = ${path}`.pipe(
        Effect.asVoid,
        Effect.mapError(onUpdateError),
      ),
  }
}

export type ThreadDeletions = ReturnType<typeof storedThreadDeletions>
