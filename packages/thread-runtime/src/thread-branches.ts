import { ThreadId } from '@harness/contracts/ids'
import { Effect, Schema } from 'effect'
import { SqlSchema } from 'effect/sql'
import type { SqlClient } from 'effect/sql'

import { onFindError, onUpdateError } from './thread-catalog-error.ts'

const AutomaticBranch = Schema.Struct({
  branch: Schema.NonEmptyString,
  head: Schema.NonEmptyString,
  token: Schema.NonEmptyString,
})

export type AutomaticBranch = typeof AutomaticBranch.Type

const BranchOwnership = Schema.Struct({
  path: Schema.NonEmptyString,
  project: Schema.NonEmptyString,
  owner: ThreadId,
  ...AutomaticBranch.fields,
})

export const migrateThreadBranches = (sql: SqlClient.SqlClient) => sql`
  CREATE TABLE IF NOT EXISTS automatic_branches (
    path TEXT PRIMARY KEY NOT NULL,
    project TEXT NOT NULL,
    owner TEXT NOT NULL,
    branch TEXT NOT NULL,
    head TEXT NOT NULL,
    token TEXT NOT NULL
  ) WITHOUT ROWID
`

export const storedThreadBranches = (sql: SqlClient.SqlClient) => {
  const record = SqlSchema.void({
    Request: BranchOwnership,
    execute: ({ path, project, owner, branch, head, token }) => sql`
      INSERT INTO automatic_branches (path, project, owner, branch, head, token)
      VALUES (${path}, ${project}, ${owner}, ${branch}, ${head}, ${token})
      ON CONFLICT (path) DO UPDATE SET project = excluded.project, owner = excluded.owner,
        branch = excluded.branch, head = excluded.head, token = excluded.token
    `,
  })

  const find = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: BranchOwnership,
    execute: (path) => sql`
      SELECT path, project, owner, branch, head, token FROM automatic_branches WHERE path = ${path}
    `,
  })

  const rename = SqlSchema.findOne({
    Request: Schema.Struct({
      path: Schema.String,
      token: Schema.String,
      branch: Schema.NonEmptyString,
    }),
    Result: Schema.Unknown,
    execute: ({ path, token, branch }) => sql`
      UPDATE automatic_branches SET branch = ${branch}
      WHERE path = ${path} AND token = ${token} RETURNING 1
    `,
  })

  const markRestore = SqlSchema.findOne({
    Request: BranchOwnership,
    Result: Schema.Unknown,
    execute: ({ path, project, branch, head, token, owner }) => sql`
      UPDATE reclaimed_worktrees SET restore_token = ${token}
      WHERE path = ${path} AND project = ${project} AND branch = ${branch} AND head = ${head}
        AND restore_token IS NULL AND EXISTS (
          SELECT 1 FROM automatic_branches WHERE path = ${path} AND project = ${project}
            AND branch = ${branch} AND head = ${head} AND owner = ${owner} AND token = ${token}
        )
      RETURNING 1
    `,
  })

  const pullRequestHeads = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Struct({ branch: Schema.NonEmptyString, head: Schema.NonEmptyString }),
    execute: (path) => sql`
      SELECT DISTINCT l.branch, json_extract(o.snapshot, '$.head') AS head
      FROM threads t
      JOIN thread_pull_requests l ON l.thread_id = t.id
      JOIN pull_request_observations o
        ON o.owner = l.owner AND o.name = l.name AND o.number = l.number
      WHERE t.cwd = ${path} AND l.source = 'Branch' AND l.dismissed = 0
        AND l.branch <> ''
    `,
  })

  return {
    record,
    branches: {
      find: (path: string) => find(path).pipe(Effect.mapError(onFindError)),
      pullRequestHeads: (path: string) => pullRequestHeads(path).pipe(Effect.mapError(onFindError)),
      rename: (path: string, token: string, branch: string) =>
        rename({ path, token, branch }).pipe(Effect.asVoid, Effect.mapError(onUpdateError)),
      restore: (original: typeof BranchOwnership.Type, branch: string) =>
        markRestore(original).pipe(
          Effect.andThen(rename({ path: original.path, token: original.token, branch })),
          sql.withTransaction,
          Effect.asVoid,
          Effect.mapError(onUpdateError),
        ),
      forget: (path: string) =>
        sql`DELETE FROM automatic_branches WHERE path = ${path}`.pipe(
          Effect.asVoid,
          Effect.mapError(onUpdateError),
        ),
    },
  }
}

export type ThreadBranches = ReturnType<typeof storedThreadBranches>['branches']
