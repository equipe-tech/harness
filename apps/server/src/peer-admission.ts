import {
  coordinationAccessSql,
  coordinationBindings,
} from '@harness/agent-loop/coordination-append'
import type { ThreadRequest } from '@harness/agent-loop/thread-requests'
import { deliverySettlement } from '@harness/agent-loop/thread-store'
import { BoardProposal } from '@harness/contracts/board'
import type { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { PeerAdmission } from '@harness/thread-runtime/thread-runtime'
import { Effect, Equal, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'

import { boardAudience } from './board-access.ts'
import { isRemoteWorktree, verifyPeerRepository } from './peer-repository.ts'

type Sql = SqlClient.SqlClient

type Start = { readonly source: ThreadId; readonly intent: ThreadRequest }

export const admissionDenied = () => new WorkspaceError({ reason: 'Unauthorized' })

const savedProposal = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Tuple([Schema.Literal('StartPeers'), BoardProposal])),
)

const matchesIntent = (
  intent: ThreadRequest,
  peer: NonNullable<BoardProposal['expansion']>['placements'][number],
) =>
  peer.create.inputId === intent.request &&
  Equal.equals(peer.create, intent.create) &&
  peer.title === intent.title &&
  peer.create.text === intent.text &&
  !intent.notify

const startRow = Effect.fnUntraced(function* (sql: Sql, { source, intent }: Start) {
  const { request, target, invitation, sequence, runId } = intent

  const [start] = yield* sql<{
    readonly command: string
    readonly operation: string
    readonly revision: number
    readonly state: string
    readonly joined: number
  }>`
    SELECT p.operation,p.state,c.command,o.revision,
      EXISTS (SELECT 1 FROM threads t JOIN coordination_starts cs ON cs.target=t.id
        JOIN agent_thread_starts a ON a.id=t.id AND a.origin_input=t.origin_input
        JOIN room_members m ON m.thread_id=t.id AND m.room=o.room
        WHERE t.id=i.thread_id AND t.origin_input=i.input_id AND cs.started_by=i.source
          AND a.request_digest IS NULL AND t.read_only=0) AS joined
    FROM board_peer_starts p
    JOIN board_invitations i USING(input_id)
    JOIN board_dispatches d USING(input_id)
    JOIN board_operations c ON c.id=p.operation AND c.actor=i.source AND c.objective=i.objective
    JOIN board_objectives o ON o.id=i.objective AND o.origin=i.source
    JOIN board_runs r ON r.thread_id=i.source AND r.objective=o.id AND r.input_id=o.input_id AND r.run_id=c.run_id
    JOIN threads t ON t.id=i.source
    JOIN room_members m ON m.thread_id=t.id AND m.room=o.room
    WHERE p.input_id=${request} AND i.thread_id=${target} AND i.source=${source}
      AND c.run_id=${runId} AND i.objective=${invitation ?? null} AND d.source_sequence=${sequence}
      AND t.read_only=0 AND o.paused=0 AND i.retired=0 AND r.revoked=0
      AND NOT EXISTS (SELECT 1 FROM thread_starts WHERE id=t.id)
      AND NOT EXISTS (
        SELECT 1 FROM thread_events e WHERE e.thread_id=i.source AND e.sequence>d.source_sequence AND (
          json_extract(e.payload,'$._tag')='ProviderAccountChanged'
          OR (json_extract(e.payload,'$._tag')='RunCancelled' AND json_extract(e.payload,'$.runId')=c.run_id)
          OR (json_extract(e.payload,'$._tag')='ThreadRequestClosed' AND json_extract(e.payload,'$.request')=i.input_id)
          OR (p.state='Reserved' AND json_extract(e.payload,'$._tag')='InputQueued' AND json_type(e.payload,'$.origin') IS NULL)
        )
      )
  `

  if (!start) {
    return yield* admissionDenied()
  }

  const [, proposal] = yield* savedProposal(start.command)
  const { expansion } = proposal
  const peer = expansion?.placements.find((entry) => entry.target === target)

  if (!expansion || !peer || expansion.objective !== invitation || !matchesIntent(intent, peer)) {
    return yield* admissionDenied()
  }

  return {
    ...start,
    audience: proposal.audience,
    approvedRevision: expansion.command.revision,
    repository: peer.repository,
  }
})

const checkAudience = Effect.fnUntraced(function* (
  sql: Sql,
  entry: Start,
  start: Effect.Success<ReturnType<typeof startRow>>,
) {
  const {
    source,
    intent: { target, request },
  } = entry

  const { audience, operation, approvedRevision, revision } = start

  const siblings = yield* sql<{ readonly id: ThreadId }>`
    SELECT i.thread_id AS id FROM board_peer_starts p JOIN board_invitations i USING(input_id)
    WHERE p.operation=${operation} AND p.state='Joined'
  `

  const members = [...audience.members, ...siblings.map(({ id }) => id)].sort()

  const expected = { ...audience, members, revision: audience.revision + 1 + siblings.length }
  const latest = yield* boardAudience(sql, { threadId: source, kind: 'User' })

  const [occupied] = yield* sql`
    SELECT 1 FROM threads WHERE id=${target} OR origin_input=${request}
    UNION ALL SELECT 1 FROM thread_starts WHERE id=${target} OR origin_input=${request}
    UNION ALL SELECT 1 FROM thread_events WHERE thread_id=${target}
  `

  if (occupied || revision !== approvedRevision + 1 || !Equal.equals(expected, latest)) {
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

    yield* checkAudience(sql, entry, saved)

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
