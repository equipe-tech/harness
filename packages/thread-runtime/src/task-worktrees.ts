import { ThreadId } from '@harness/contracts/ids'
import { Effect, Option, Schema } from 'effect'
import { SqlSchema } from 'effect/sql'
import type { SqlClient } from 'effect/sql'

import { onFindError, onUpdateError } from './thread-catalog-error.ts'

const TaskWorktree = Schema.Struct({
  worker: ThreadId,
  coordinator: ThreadId,
  repository: Schema.NonEmptyString,
  root: Schema.NonEmptyString,
  prefix: Schema.String,
  path: Schema.NonEmptyString,
  head: Schema.NonEmptyString,
  reported: Schema.NonEmptyString,
  failedCall: Schema.NullOr(Schema.String),
  failure: Schema.NullOr(Schema.String),
  ready: Schema.BooleanFromBit,
})

export const createTaskWorktrees = (sql: SqlClient.SqlClient) => sql`
  CREATE TABLE IF NOT EXISTS task_worktrees (
    worker TEXT PRIMARY KEY NOT NULL,
    coordinator TEXT NOT NULL,
    repository TEXT NOT NULL,
    root TEXT NOT NULL,
    prefix TEXT NOT NULL,
    path TEXT NOT NULL,
    head TEXT NOT NULL,
    reported TEXT NOT NULL,
    failedCall TEXT,
    failure TEXT,
    ready INTEGER NOT NULL DEFAULT 0
  ) WITHOUT ROWID
`

export const storedTaskWorktrees = (sql: SqlClient.SqlClient) => {
  const find = SqlSchema.findOneOption({
    Request: ThreadId,
    Result: TaskWorktree,
    execute: (worker) => sql`SELECT * FROM task_worktrees WHERE worker = ${worker}`,
  })

  const list = SqlSchema.findAll({
    Request: Schema.Void,
    Result: TaskWorktree,
    execute: () => sql`SELECT * FROM task_worktrees ORDER BY worker`,
  })

  return {
    find: (worker: ThreadId) =>
      find(worker).pipe(Effect.mapError(onFindError), Effect.map(Option.getOrUndefined)),
    list: list(undefined).pipe(Effect.mapError(onFindError)),
    save: ({
      worker,
      coordinator,
      repository,
      root,
      prefix,
      path,
      head,
    }: Pick<
      typeof TaskWorktree.Type,
      'worker' | 'coordinator' | 'repository' | 'root' | 'prefix' | 'path' | 'head'
    >) =>
      sql`
        INSERT INTO task_worktrees
          (worker, coordinator, repository, root, prefix, path, head, reported)
        VALUES
          (${worker}, ${coordinator}, ${repository}, ${root}, ${prefix}, ${path}, ${head}, ${head})
        ON CONFLICT (worker) DO NOTHING
      `.pipe(Effect.asVoid, Effect.mapError(onUpdateError)),
    setHead: (worker: ThreadId, head: string) =>
      sql`UPDATE task_worktrees SET head = ${head} WHERE worker = ${worker}`.pipe(
        Effect.asVoid,
        Effect.mapError(onUpdateError),
      ),
    setReported: (worker: ThreadId, reported: string) =>
      sql`UPDATE task_worktrees SET reported = ${reported} WHERE worker = ${worker}`.pipe(
        Effect.asVoid,
        Effect.mapError(onUpdateError),
      ),
    setFailure: (worker: ThreadId, failedCall: string, failure: string) =>
      sql`
        UPDATE task_worktrees SET failedCall = ${failedCall}, failure = ${failure}
        WHERE worker = ${worker}
      `.pipe(Effect.asVoid, Effect.mapError(onUpdateError)),
    setReady: (worker: ThreadId, ready: boolean) =>
      sql`UPDATE task_worktrees SET ready = ${ready ? 1 : 0} WHERE worker = ${worker}`.pipe(
        Effect.asVoid,
        Effect.mapError(onUpdateError),
      ),
    forget: (worker: ThreadId) =>
      sql`DELETE FROM task_worktrees WHERE worker = ${worker}`.pipe(
        Effect.asVoid,
        Effect.mapError(onUpdateError),
      ),
  }
}
