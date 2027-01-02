import { latestDecision, refusedProposal } from '@harness/agent-loop/run-authority'
import { deliverySettlement } from '@harness/agent-loop/thread-store'
import { BoardExpansion, boardLimits } from '@harness/contracts/board'
import type { BoardAudience, BoardStart } from '@harness/contracts/board'
import type { ToolCallId } from '@harness/contracts/ids'
import { Effect, Equal, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'

import { accessBoard, boardAudience, boardFailure } from './board-access.ts'
import { reserveInvitation, savedDispatch, saveDispatch } from './board-dispatch.ts'
import type { BoardExecution } from './board-execution.ts'
import {
  advanceBoard,
  checkBoardBudget,
  recordBoardChange,
  savedOperation,
} from './board-journal.ts'
import { proposeTeam } from './board-proposal.ts'

type Sql = SqlClient.SqlClient

export const savedExpansion = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Tuple([
      Schema.Literal('StartPeers'),
      BoardExpansion,
      Schema.NullOr(Schema.NonEmptyString),
    ]),
  ),
)

const replay = Effect.fnUntraced(function* (sql: Sql, actor: BoardExecution, command: BoardStart) {
  const saved = yield* savedOperation(sql, actor)

  if (!saved) {
    return
  }

  const [, expansion] = yield* savedExpansion(saved.command).pipe(
    Effect.mapError(() => boardFailure('Conflict')),
  )

  return Equal.equals(expansion.command, command)
    ? { expansion, receipt: saved.receipt }
    : yield* boardFailure('Conflict')
})

const unusedApproval = Effect.fnUntraced(function* (
  sql: Sql,
  actor: BoardExecution,
  audience: BoardAudience,
) {
  const decision = latestDecision(actor.decisions, 'Peers')

  if (decision?.action !== 'Approved' || decision.proposal.audience.room !== audience.room) {
    return
  }

  const { inputId, proposal } = decision

  const [used] = yield* sql`
    SELECT 1 FROM board_operations WHERE actor=${actor.threadId} AND run_id=${actor.runId}
      AND json_extract(command,'$[0]')='StartPeers' AND json_extract(command,'$[2]')=${inputId}
  `

  return used ? undefined : { inputId, limit: proposal.limit }
})

const startedBatch = Effect.fnUntraced(function* (
  sql: Sql,
  { threadId, runId }: BoardExecution,
  peers: BoardStart['peers'],
) {
  const saved = yield* sql<{ readonly command: string }>`
    SELECT command FROM board_operations o WHERE actor=${threadId} AND run_id=${runId}
      AND json_extract(command,'$[0]')='StartPeers' AND EXISTS (
        SELECT 1 FROM board_peer_starts p WHERE p.operation=o.id AND (p.state='Joined' OR NOT EXISTS (
          SELECT 1 FROM thread_events WHERE thread_id=o.actor AND ${deliverySettlement(sql)}
            AND json_extract(payload,'$._tag')='ThreadRequestClosed'
            AND json_extract(payload,'$.request')=p.input_id
        ))
      )
  `

  const batches = yield* Effect.forEach(saved, ({ command }) => savedExpansion(command))

  return batches.some(([, { command }]) => Equal.equals(command.peers, peers))
})

const reserve = Effect.fnUntraced(function* (
  sql: Sql,
  actor: BoardExecution,
  toolCallId: ToolCallId,
  expansion: BoardExpansion,
  approval: string | null,
  allowed: number,
) {
  const { placements } = expansion
  const { objective, room } = yield* accessBoard(sql, actor)

  yield* checkBoardBudget(sql, actor)

  const receipt = yield* advanceBoard(sql, objective)

  yield* recordBoardChange(sql, actor, JSON.stringify(['StartPeers', expansion, approval]), receipt)

  yield* sql`
    UPDATE team_boards SET slots = ${allowed - placements.length} WHERE room = ${room}
  `

  for (const { target, title, create } of placements) {
    const request = create.inputId

    const [occupied] = yield* sql`
      SELECT 1 FROM threads WHERE id = ${target} OR origin_input = ${request}
      UNION ALL SELECT 1 FROM thread_starts WHERE id = ${target} OR origin_input = ${request}
      UNION ALL SELECT 1 FROM agent_thread_starts WHERE id = ${target} OR origin_input = ${request}
      UNION ALL SELECT 1 FROM thread_events WHERE thread_id = ${target}
    `

    if (occupied) {
      return yield* boardFailure('Conflict')
    }

    yield* reserveInvitation(sql, actor, { objective, member: target, inputId: request })

    yield* saveDispatch(sql, actor, {
      _tag: 'ThreadRequested',
      request,
      runId: actor.runId,
      toolCallId,
      target,
      title,
      create,
      text: create.text,
      notify: false,
      invitation: objective,
    })

    yield* sql`INSERT INTO board_peer_starts(input_id, operation, state)
      VALUES (${request},${actor.operation},'Reserved')`
  }

  return receipt
})

const preparedExpansion = Effect.fnUntraced(function* (
  command: BoardStart,
  audience: BoardAudience,
  prepared: BoardExpansion,
) {
  const expansion = yield* Schema.decodeUnknownEffect(BoardExpansion)(prepared)

  if (
    !Equal.equals(expansion.command, command) ||
    expansion.placements.some(
      ({ create }) => create.project !== audience.project || create.group !== audience.group,
    )
  ) {
    return yield* boardFailure('Conflict')
  }

  return expansion
})

const startBatch = Effect.fnUntraced(function* (
  sql: Sql,
  actor: BoardExecution,
  toolCallId: ToolCallId,
  command: BoardStart,
  audience: BoardAudience,
  prepared: BoardExpansion,
) {
  if (refusedProposal(actor.decisions, 'Peers')) {
    return yield* boardFailure('Denied')
  }

  if (yield* startedBatch(sql, actor, command.peers)) {
    return yield* boardFailure('AlreadyStarted')
  }

  const { slots } = yield* accessBoard(sql, actor)
  const expansion = yield* preparedExpansion(command, audience, prepared)
  const count = expansion.placements.length
  const { limit = boardLimits.starts } = command

  const approval = slots < count ? yield* unusedApproval(sql, actor, audience) : undefined
  const allowed = approval ? approval.limit : Math.min(slots, limit)

  if (allowed < count) {
    return yield* proposeTeam(sql, actor, { _tag: 'Peers', audience, limit }, { expansion })
  }

  const receipt = yield* reserve(
    sql,
    actor,
    toolCallId,
    expansion,
    approval?.inputId ?? null,
    allowed,
  )

  return { expansion, receipt }
})

const prepareBatch = Effect.fnUntraced(function* (
  sql: Sql,
  actor: BoardExecution,
  command: BoardStart,
  capacity: boolean,
) {
  const { objective } = yield* accessBoard(sql, actor)
  const audience = yield* boardAudience(sql, actor.threadId)

  if (!audience) {
    return yield* boardFailure('Changed')
  }

  if (command.limit !== undefined && command.limit < command.peers.length) {
    return yield* boardFailure('InvalidInput')
  }

  return capacity ? { _tag: 'Prepare' as const, objective, audience } : yield* boardFailure('Limit')
})

export const expandBoard = Effect.fnUntraced(function* (
  sql: Sql,
  actor: BoardExecution,
  toolCallId: ToolCallId,
  command: BoardStart,
  capacity: boolean,
  prepared?: BoardExpansion,
) {
  yield* accessBoard(sql, actor)

  if (!actor.mayCoordinate) {
    return yield* boardFailure('Denied')
  }

  let started = yield* replay(sql, actor, command)

  if (!started) {
    const batch = yield* prepareBatch(sql, actor, command, capacity)

    if (!prepared) {
      return batch
    }

    const result = yield* startBatch(sql, actor, toolCallId, command, batch.audience, prepared)

    if ('_tag' in result) {
      return result
    }

    started = result
  }

  const { receipt, expansion } = started

  const dispatches = yield* Effect.forEach(expansion.placements, ({ target, create }) =>
    savedDispatch(sql, actor, {
      objective: receipt.objective,
      member: target,
      inputId: create.inputId,
    }),
  )

  return { _tag: 'Saved' as const, receipt, dispatches }
})
