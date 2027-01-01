import {
  heldWaitsSql,
  readHeldWaits,
  savedWaits,
  WaitNames,
} from '@harness/agent-loop/background-waits'
import {
  invitationCommands,
  invitationRequest,
  peerNamesSql,
} from '@harness/agent-loop/request-waits'
import type { RequestOutcome } from '@harness/agent-loop/thread-requests'
import { projectThreadStatus } from '@harness/agent-loop/thread-status'
import {
  deliverySettlement,
  lifecycleEvent,
  receiptEvent,
  requestedEvent,
  workspaceWaitSequences,
} from '@harness/agent-loop/thread-store'
import type { InputId, ThreadId } from '@harness/contracts/ids'
import type { ThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Effect, Schema, Struct } from 'effect'
import type { SqlClient } from 'effect/sql'

import { toEvent } from './workspace-snapshot.ts'
import { EventRow, latestRunRows } from './workspace-thread-rows.ts'
import { ThreadRow } from './workspace-thread-summary.ts'

const decodeEvents = Schema.decodeUnknownEffect(Schema.Array(EventRow))

const decodeDirectoryWaits = Schema.decodeUnknownEffect(
  Schema.Struct({
    names: Schema.NullOr(WaitNames),
    hidden: Schema.fromJsonString(Schema.Array(Schema.NonEmptyString)),
  }),
)

const directoryWaits = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, id: ThreadId) {
  const [row] = yield* sql`
    WITH held AS MATERIALIZED (
      SELECT ${sql.literal(heldWaitsSql('t.id', peerNamesSql))} AS names
      FROM (SELECT ${id} AS id) t
    )
    SELECT names, CASE WHEN names IS NULL THEN '[]' ELSE (${invitationCommands(sql, id)}) END AS hidden
    FROM held
  `

  return yield* decodeDirectoryWaits(row)
})

export const invitationPeers = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  source: ThreadId,
  candidates: ReadonlyArray<ThreadId>,
) {
  if (candidates.length === 0) {
    return new Set<ThreadId>()
  }

  const peers = yield* sql<{ readonly peer: ThreadId }>`
    SELECT json_extract(payload, '$.target') AS peer FROM thread_events INDEXED BY thread_events_requests
    WHERE thread_id = ${source} AND ${requestedEvent(sql)} AND ${invitationRequest(sql)}
      AND json_extract(payload, '$.target') IN ${sql.in(candidates)}
    UNION
    SELECT thread_id AS peer FROM thread_events INDEXED BY thread_events_requests
    WHERE thread_id IN ${sql.in(candidates)} AND ${requestedEvent(sql)} AND ${invitationRequest(sql)}
      AND json_extract(payload, '$.target') = ${source}
  `

  return new Set(peers.map(({ peer }) => peer))
})

export const latestRunEvents = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  id: ThreadId,
) {
  return (yield* decodeEvents(yield* latestRunRows(sql, sql`${id}`))).map(toEvent)
})

const receiptEvents = (sql: SqlClient.SqlClient, target: ThreadId) => sql`
  UNION ALL
  SELECT sequence, recorded_at AS recordedAt, json_patch('{}', json_object(
    '_tag', 'InputQueued', 'text', '', 'mentions', json('[]'), 'attachments', json('[]'),
    'inputId', json_extract(payload, '$.inputId'),
    'delivery', json_extract(payload, '$.delivery'),
    'origin', json(json_extract(payload, '$.origin')),
    'background', json(CASE WHEN json_type(payload, '$.background') = 'array' THEN (
      SELECT json_group_array(json_object(
        'id', json_extract(value, '$.id'), 'status', json_extract(value, '$.status')
      )) FROM json_each(payload, '$.background')
    ) END)
  )) AS data
  FROM thread_events INDEXED BY thread_events_input_receipt
  WHERE thread_id = ${target} AND ${receiptEvent(sql)}
    AND json_extract(payload, '$._tag') = 'InputQueued'
    AND (json_type(payload, '$.origin') = 'object' OR json_type(payload, '$.background') = 'array')
`

const progressEvents = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, target: ThreadId) {
  const tag = sql`json_extract(payload, '$._tag')`
  const waits = workspaceWaitSequences(sql, sql`${target}`, sql`0`, true)

  const rows = yield* sql`
    SELECT sequence, recorded_at AS recordedAt, payload AS data
    FROM thread_events WHERE thread_id = ${target} AND ${lifecycleEvent(sql)}
    UNION ALL
    SELECT sequence, recorded_at AS recordedAt, payload AS data
    FROM thread_events INDEXED BY thread_events_delivery_settled_case
    WHERE thread_id = ${target} AND ${deliverySettlement(sql)} AND ${tag} = 'InputWithdrawn'
    ${receiptEvents(sql, target)}
    UNION ALL
    SELECT sequence, recorded_at AS recordedAt, payload AS data
    FROM thread_events WHERE thread_id = ${target} AND sequence IN (${waits})
    ORDER BY sequence
  `

  return (yield* decodeEvents(rows)).map(toEvent)
})

export const readProgress = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  { id, readSequence }: Pick<typeof ThreadRow.Type, 'id' | 'readSequence'>,
  active: Effect.Effect<boolean>,
  directory?: {
    readonly sent: ReadonlyMap<InputId, { readonly closed?: RequestOutcome }> | undefined
  },
) {
  const { names, hidden } = directory
    ? yield* directoryWaits(sql, id)
    : { names: yield* readHeldWaits(sql, id), hidden: [] }

  const before = yield* active
  const open = Array.from(directory?.sent?.values() ?? []).some(({ closed }) => !closed)

  const { waits, events } = open
    ? yield* sql.withTransaction(
        Effect.all({ waits: savedWaits(sql).read(id), events: progressEvents(sql, id) }),
      )
    : {
        waits: [],
        events: yield* latestRunEvents(sql, id),
      }

  return {
    events,
    hidden,
    live: projectThreadStatus(events, readSequence, before || (yield* active), names),
    waits,
  }
})

const decodeMembers = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct(Struct.pick(ThreadRow.fields, ['id', 'title', 'readSequence', 'lifecycle'])),
  ),
)

export const memberStatuses = (
  sql: SqlClient.SqlClient,
  authority: ThreadAuthority,
  source: ThreadId,
) =>
  Effect.fnUntraced(function* (ids: ReadonlyArray<ThreadId>) {
    const rows = yield* sql`
      SELECT id, title, read_sequence AS readSequence, lifecycle
      FROM threads JOIN room_members ON room_members.thread_id = threads.id
      WHERE room = (SELECT room FROM room_members WHERE thread_id = ${source})
        AND id IN ${sql.in(ids)}
      ORDER BY id
    `

    return yield* Effect.forEach(
      yield* decodeMembers(rows),
      Effect.fnUntraced(function* (entry) {
        const { id, title, lifecycle } = entry

        const status =
          id === source
            ? 'Running'
            : (yield* readProgress(sql, entry, authority.isLive(id))).live.status

        return {
          thread: id,
          ...(title && { title }),
          status,
          ...(id === source && { you: true }),
          ...(lifecycle && lifecycle.state !== 'Active' && { lifecycle: lifecycle.state }),
        }
      }),
      { concurrency: 4 },
    )
  })
