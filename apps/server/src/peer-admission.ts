import {
  coordinationAccessSql,
  coordinationBindings,
} from '@harness/agent-loop/coordination-append'
import type { ThreadRequest } from '@harness/agent-loop/thread-requests'
import { deliverySettlement } from '@harness/agent-loop/thread-store'
import type { BoardExpansion } from '@harness/contracts/board'
import type { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { PeerAdmission } from '@harness/thread-runtime/thread-runtime'
import { Effect, Equal } from 'effect'
import type { SqlClient } from 'effect/sql'

import { savedExpansion } from './board-expansion.ts'
import { isRemoteWorktree, verifyPeerRepository } from './peer-repository.ts'

type Sql = SqlClient.SqlClient

type Start = { readonly source: ThreadId; readonly intent: ThreadRequest }

export const admissionDenied = () => new WorkspaceError({ reason: 'Unauthorized' })

const matchesIntent = (intent: ThreadRequest, peer: BoardExpansion['placements'][number]) =>
  peer.create.inputId === intent.request &&
  Equal.equals(peer.create, intent.create) &&
  peer.title === intent.title &&
  peer.create.text === intent.text &&
  !intent.notify

const startRow = Effect.fnUntraced(function* (sql: Sql, { source, intent }: Start) {
  const { request, target, invitation, sequence, runId } = intent

  const [start] = yield* sql<{
    readonly command: string
    readonly project: string
    readonly group: string
    readonly state: string
    readonly joined: number
  }>`
    SELECT p.state,c.command,b.project,b.group_id AS "group",
      EXISTS (SELECT 1 FROM threads t JOIN coordination_starts cs ON cs.target=t.id
        JOIN agent_thread_starts a ON a.id=t.id AND a.origin_input=t.origin_input
        JOIN room_members m ON m.thread_id=t.id AND m.room=o.room
        WHERE t.id=i.thread_id AND t.origin_input=i.input_id AND cs.started_by=i.source
          AND a.request_digest IS NULL AND t.read_only=0) AS joined
    FROM board_peer_starts p
    JOIN board_invitations i USING(input_id)
    JOIN board_dispatches d USING(input_id)
    JOIN board_operations c ON c.id=p.operation AND c.actor=i.source AND c.objective=i.objective
    JOIN board_objectives o ON o.id=i.objective JOIN team_boards b ON b.room=o.room
    JOIN threads t ON t.id=i.source
    JOIN room_members m ON m.thread_id=t.id AND m.room=o.room
    WHERE p.input_id=${request} AND i.thread_id=${target} AND i.source=${source}
      AND c.run_id=${runId} AND i.objective=${invitation ?? null} AND d.source_sequence=${sequence}
      AND t.read_only=0 AND i.retired=0
      AND NOT EXISTS (SELECT 1 FROM thread_starts WHERE id=t.id)
      AND NOT EXISTS (
        SELECT 1 FROM thread_events e WHERE e.thread_id=i.source AND e.sequence>d.source_sequence AND (
          json_extract(e.payload,'$._tag')='ProviderAccountChanged'
          OR (json_extract(e.payload,'$._tag')='RunCancelled' AND json_extract(e.payload,'$.runId')=c.run_id)
          OR (json_extract(e.payload,'$._tag')='ThreadRequestClosed' AND json_extract(e.payload,'$.request')=i.input_id)
        )
      )
  `

  if (!start) {
    return yield* admissionDenied()
  }

  const [, expansion] = yield* savedExpansion(start.command)
  const peer = expansion.placements.find((entry) => entry.target === target)

  if (
    !peer ||
    !matchesIntent(intent, peer) ||
    peer.create.project !== start.project ||
    peer.create.group !== start.group
  ) {
    return yield* admissionDenied()
  }

  return { ...start, repository: peer.repository }
})

const checkVacant = Effect.fnUntraced(function* (sql: Sql, { target, request }: ThreadRequest) {
  const [occupied] = yield* sql`
    SELECT 1 FROM threads WHERE id=${target} OR origin_input=${request}
    UNION ALL SELECT 1 FROM thread_starts WHERE id=${target} OR origin_input=${request}
    UNION ALL SELECT 1 FROM thread_events WHERE thread_id=${target}
  `

  if (occupied) {
    return yield* admissionDenied()
  }
})

const examine = Effect.fnUntraced(
  function* (sql: Sql, entry: Start) {
    const [allowed] = yield* sql.unsafe(
      coordinationAccessSql,
      coordinationBindings({ coordination: { source: entry.source } }),
    )

    if (!allowed) {
      return yield* admissionDenied()
    }

    const saved = yield* startRow(sql, entry)

    if (saved.state === 'Joined' && saved.joined) {
      return true
    }

    if (saved.state !== 'Reserved') {
      return yield* admissionDenied()
    }

    yield* checkVacant(sql, entry.intent)

    const checkout = entry.intent.create?.checkout

    if (isRemoteWorktree(checkout)) {
      if (!checkout.source || !saved.repository) {
        return yield* admissionDenied()
      }

      return { repository: saved.repository }
    }

    return false
  },
  Effect.mapError((error) =>
    error._tag === 'WorkspaceError' ? error : new WorkspaceError({ reason: 'Unavailable' }),
  ),
)

export const authorizePeer = (sql: Sql | undefined, entry: Start) =>
  sql
    ? sql.withTransaction(examine(sql, entry)).pipe(
        Effect.tap((grant) => verifyPeerRepository(entry.intent.create, grant)),
        Effect.mapError((error) =>
          error._tag === 'WorkspaceError' ? error : new WorkspaceError({ reason: 'Unavailable' }),
        ),
      )
    : Effect.fail(admissionDenied())

export const peerAdmission = (entry: Start): PeerAdmission =>
  Effect.fnUntraced(
    function* (sql, stage) {
      const grant = yield* examine(sql, entry)

      if (grant === true) {
        return yield* admissionDenied()
      }

      if (stage === 'Check') {
        return grant || undefined
      }

      yield* verifyPeerRepository(entry.intent.create, grant)

      const [armed] = yield* sql`UPDATE board_peer_starts SET state='Placing'
      WHERE input_id=${entry.intent.request} AND state='Reserved' RETURNING input_id`

      if (!armed) {
        return yield* admissionDenied()
      }
    },
    Effect.mapError((error) =>
      error._tag === 'WorkspaceError' ? error : new WorkspaceError({ reason: 'Unavailable' }),
    ),
  )

export const waitingForPeers = Effect.fnUntraced(
  function* (sql: Sql | undefined, { intent, source }: Start) {
    if (!intent.invitation || !intent.create) {
      return false
    }

    if (!sql) {
      return yield* admissionDenied()
    }

    const [waiting] =
      yield* sql`SELECT 1 FROM board_peer_starts p JOIN board_dispatches d USING(input_id)
    WHERE p.operation=(SELECT operation FROM board_peer_starts WHERE input_id=${intent.request})
    AND p.state='Reserved' AND NOT EXISTS (
      SELECT 1 FROM thread_events WHERE thread_id=${source} AND sequence>d.source_sequence AND ${deliverySettlement(sql)}
      AND json_extract(payload,'$._tag')='ThreadRequestClosed' AND json_extract(payload,'$.request')=p.input_id
    ) LIMIT 1`

    return !!waiting
  },
  Effect.mapError((error) =>
    error._tag === 'WorkspaceError' ? error : new WorkspaceError({ reason: 'Unavailable' }),
  ),
)
