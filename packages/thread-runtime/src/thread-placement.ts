import { InputId, ThreadId } from '@harness/contracts/ids'
import { ThreadSettings } from '@harness/contracts/thread-settings'
import { Effect, Schema } from 'effect'
import { SqlSchema } from 'effect/sql'
import type { SqlClient } from 'effect/sql'

import { invalidCoordination } from './coordination-policy.ts'
import { recordStart } from './coordination.ts'
import type { AutomaticBranch, storedThreadBranches } from './thread-branches.ts'
import { ThreadCatalogError } from './thread-catalog-error.ts'

export const StoredThread = Schema.Struct({
  cwd: Schema.NonEmptyString,
  systemPrompt: Schema.String,
  ...ThreadSettings.fields,
  account: Schema.NullOr(Schema.NonEmptyString),
})

type Placement = Omit<typeof StoredThread.Type, 'account'> & {
  readonly startId?: ThreadId | undefined
  readonly account?: string | undefined
  readonly automaticBranch?: AutomaticBranch | undefined
  readonly project?: string | undefined
  readonly group?: string | undefined
  readonly origin?: InputId | undefined
  readonly agent?:
    | { readonly source: ThreadId; readonly title: string; readonly allocation: string }
    | undefined
}

export const placementGroup = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  project: string,
  group: string,
  member?: ThreadId,
) {
  const [row] = yield* sql<{ readonly thread_group: string }>`
    WITH members AS (
      SELECT id, thread_group FROM threads
      WHERE coordinator IS NULL AND archived_at IS NULL AND COALESCE(project, cwd) = ${project}
        AND json_extract(thread_group, '$.id') = ${group}
    )
    SELECT thread_group FROM members
    WHERE NOT EXISTS (SELECT 1 FROM thread_starts s WHERE s.id = members.id)
      AND ${member === undefined ? sql`1` : sql`EXISTS (SELECT 1 FROM members WHERE id = ${member})`}
      AND NOT EXISTS (SELECT 1 FROM projects WHERE path = ${project} AND removed_at IS NOT NULL)
    LIMIT 1
  `

  if (!row) {
    return yield* invalidCoordination()
  }

  return row.thread_group
})

export const storedThreadPlacement = (
  sql: SqlClient.SqlClient,
  record: ReturnType<typeof storedThreadBranches>['record'],
) => {
  const insert = SqlSchema.findOne({
    Result: Schema.Struct({ id: ThreadId }),
    Request: Schema.Struct({
      id: ThreadId,
      ...StoredThread.fields,
      project: Schema.NullOr(Schema.String),
      group: Schema.NullOr(Schema.NonEmptyString),
      threadGroup: Schema.NullOr(Schema.NonEmptyString),
      origin: Schema.NullOr(InputId),
      title: Schema.NullOr(Schema.NonEmptyString),
      allocation: Schema.NullOr(Schema.NonEmptyString),
    }),
    execute: ({
      id,
      cwd,
      systemPrompt,
      model,
      thinking,
      speed,
      account,
      project,
      group,
      threadGroup,
      origin,
      title,
      allocation,
    }) => {
      const allowed =
        allocation === null
          ? sql`NOT EXISTS (SELECT 1 FROM agent_thread_starts WHERE origin_input = ${origin} OR id = ${id})`
          : sql`EXISTS (SELECT 1 FROM agent_thread_starts WHERE origin_input = ${origin} AND id = ${id} AND allocation = ${allocation} AND request_digest IS NOT NULL)`

      return sql`
        INSERT INTO threads (id, cwd, system_prompt, model, thinking, speed, account, project,
          origin_input, title, thread_group, origin_group)
        SELECT ${id}, ${cwd}, ${systemPrompt}, ${model}, ${thinking}, ${speed}, ${account}, ${project},
          ${origin}, ${title}, ${threadGroup}, ${group}
        WHERE NOT EXISTS (
          SELECT 1 FROM thread_starts WHERE origin_input = ${origin}
            AND (id <> ${id} OR json_extract(request, '$.group') IS NOT ${group}
              OR json_extract(request, '$.project') <> ${project ?? cwd})
        )
          AND ${allowed}
        RETURNING id
      `
    },
  })

  return ({
    startId,
    project,
    group,
    origin,
    account,
    automaticBranch,
    agent,
    ...thread
  }: Placement) => {
    const id = startId ?? ThreadId.make(crypto.randomUUID())

    const { title, allocation } = agent ?? { title: null, allocation: null }

    const save = (threadGroup: string | null) =>
      insert({
        id,
        ...thread,
        account: account ?? null,
        project: project ?? null,
        group: group ?? null,
        threadGroup,
        origin: origin ?? null,
        title,
        allocation,
      })

    const create =
      automaticBranch === undefined && agent === undefined && group === undefined
        ? save(null)
        : sql.withTransaction(
            Effect.gen(function* () {
              if (agent && group !== undefined) {
                return yield* invalidCoordination()
              }

              const current =
                group === undefined
                  ? null
                  : yield* placementGroup(sql, project ?? thread.cwd, group)

              yield* save(current)

              if (agent) {
                yield* recordStart(sql, agent.source, id)

                yield* sql`UPDATE agent_thread_starts SET request_digest = NULL WHERE id = ${id}`
              }

              if (automaticBranch) {
                yield* record({
                  ...automaticBranch,
                  path: thread.cwd,
                  project: project ?? thread.cwd,
                  owner: id,
                })
              }
            }),
          )

    return create.pipe(
      Effect.as(id),
      Effect.mapError((cause) => new ThreadCatalogError({ operation: 'create', cause })),
    )
  }
}
