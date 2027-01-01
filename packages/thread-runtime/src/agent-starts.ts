import { InputId, ThreadId } from '@harness/contracts/ids'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'
import { SqlSchema } from 'effect/sql'
import type { SqlClient } from 'effect/sql'

import { invalidMembers, placementGroup } from './group-members.ts'

type AdmissionStage = 'Check' | 'Insert'

export type PeerAdmission = (
  sql: SqlClient.SqlClient,
  stage: AdmissionStage,
) => Effect.Effect<void | { readonly repository: string }, WorkspaceError>

export const admitPeer = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  project: string,
  group: string | undefined,
  source: ThreadId,
  admission: PeerAdmission,
  stage: AdmissionStage,
) {
  if (group === undefined) {
    return yield* invalidMembers()
  }

  const current = yield* placementGroup(sql, project, group, source)

  const grant = yield* admission(sql, stage)

  return { current, grant }
})

const AgentStart = Schema.Struct({
  id: ThreadId,
  origin: InputId,
  allocation: Schema.NullOr(Schema.String.check(Schema.isUUID(4))),
  digest: Schema.NullOr(Schema.NonEmptyString),
  source: Schema.NullOr(ThreadId),
})

export const findAgentStart = (sql: SqlClient.SqlClient) =>
  SqlSchema.findOneOption({
    Request: Schema.Struct({ id: ThreadId, origin: InputId }),
    Result: AgentStart,
    execute: ({ id, origin }) => sql`
      SELECT s.id, s.origin_input AS origin, s.allocation, s.request_digest AS digest,
        (SELECT c.started_by FROM threads t JOIN coordination_starts c ON c.target = t.id
          WHERE t.id = s.id AND t.origin_input = s.origin_input AND t.coordinator IS NULL) AS source
      FROM agent_thread_starts s
      WHERE s.id = ${id} OR s.origin_input = ${origin}
    `,
  })

export const savedPlacement = (
  start: typeof AgentStart.Type,
  source: ThreadId,
  id: ThreadId,
  origin: InputId,
) => start.id === id && start.origin === origin && start.digest === null && start.source === source
