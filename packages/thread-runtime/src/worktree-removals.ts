import { Effect, Schema } from 'effect'
import { SqlSchema } from 'effect/sql'
import type { SqlClient } from 'effect/sql'

import { onFindError, onUpdateError } from './thread-catalog-error.ts'

const SavedRemoval = Schema.Struct({
  detached: Schema.NonEmptyString,
  path: Schema.NonEmptyString,
  project: Schema.NonEmptyString,
  identity: Schema.NonEmptyString,
  original: Schema.NonEmptyString,
  released: Schema.BooleanFromBit,
})

type WorktreeRemovalRecord = typeof SavedRemoval.Type

export const migrateWorktreeRemovals = (sql: SqlClient.SqlClient) =>
  sql`
    CREATE TABLE IF NOT EXISTS removed_worktrees (
      detached TEXT PRIMARY KEY NOT NULL,
      path TEXT NOT NULL,
      project TEXT NOT NULL,
      identity TEXT NOT NULL,
      original TEXT NOT NULL,
      released INTEGER NOT NULL DEFAULT 0
    ) WITHOUT ROWID
  `

export const storedWorktreeRemovals = (sql: SqlClient.SqlClient) => {
  const pending = SqlSchema.findAll({
    Request: Schema.Void,
    Result: SavedRemoval,
    execute: () =>
      sql`SELECT detached, path, project, identity, original, released FROM removed_worktrees ORDER BY detached`,
  })

  return {
    pending: pending(undefined).pipe(Effect.mapError(onFindError)),
    record: ({
      detached,
      path,
      project,
      identity,
      original,
    }: Pick<WorktreeRemovalRecord, 'detached' | 'path' | 'project' | 'identity' | 'original'>) =>
      sql`
        INSERT INTO removed_worktrees (detached, path, project, identity, original)
        VALUES (${detached}, ${path}, ${project}, ${identity}, ${original})
      `.pipe(Effect.asVoid, Effect.mapError(onUpdateError)),
    release: (detached: string) =>
      sql`UPDATE removed_worktrees SET released = 1 WHERE detached = ${detached}`.pipe(
        Effect.asVoid,
        Effect.mapError(onUpdateError),
      ),
    forget: (detached: string) =>
      sql`DELETE FROM removed_worktrees WHERE detached = ${detached}`.pipe(
        Effect.asVoid,
        Effect.mapError(onUpdateError),
      ),
  }
}

export type WorktreeRemovals = ReturnType<typeof storedWorktreeRemovals>
