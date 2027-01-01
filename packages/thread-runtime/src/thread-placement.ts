import { InputId, ThreadId } from '@harness/contracts/ids'
import { ThreadSettings } from '@harness/contracts/thread-settings'
import { Effect, Schema } from 'effect'
import { SqlSchema } from 'effect/sql'
import type { SqlClient } from 'effect/sql'

import { admitPeer } from './agent-starts.ts'
import type { PeerAdmission } from './agent-starts.ts'
import { recordStart } from './coordination.ts'
import { placementGroup } from './group-members.ts'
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
    | {
        readonly source: ThreadId
        readonly title: string | undefined
        readonly allocation: string
        readonly admission?: PeerAdmission | undefined
      }
    | undefined
}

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
        title: title ?? null,
        allocation,
      })

    const create =
      automaticBranch === undefined && agent === undefined && group === undefined
        ? save(null)
        : sql.withTransaction(
            Effect.gen(function* () {
              const folder = project ?? thread.cwd

              const current = agent?.admission
                ? (yield* admitPeer(sql, folder, group, agent.source, agent.admission, 'Insert'))
                    .current
                : group === undefined
                  ? null
                  : yield* placementGroup(sql, folder, group)

              yield* save(current)

              if (agent) {
                yield* recordStart(sql, agent.source, id)

                yield* sql`UPDATE agent_thread_starts SET request_digest = NULL WHERE id = ${id}`
              }

              if (automaticBranch) {
                yield* record({
                  ...automaticBranch,
                  path: thread.cwd,
                  project: folder,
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
