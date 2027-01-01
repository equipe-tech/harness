import { revisesPeers } from '@harness/agent-loop/run-authority'
import { BoardError, BoardExpansion, boardLimits } from '@harness/contracts/board'
import type { BoardProposal, BoardStart, ObjectiveId } from '@harness/contracts/board'
import type { ToolCallId } from '@harness/contracts/ids'
import { Effect, Equal, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'

import { accessObjective, boardAudience } from './board-access.ts'
import { savedDispatch, saveDispatch } from './board-dispatch.ts'
import type { BoardExecution } from './board-execution.ts'
import {
  advanceBoard,
  checkBoardBudget,
  recordBoardChange,
  recordedBoardChange,
  reserveInvitation,
} from './board-journal.ts'
import { proposeTeam } from './board-proposal.ts'

type Sql = SqlClient.SqlClient

type Approved = BoardProposal & { readonly expansion: BoardExpansion }

const failure = (reason: BoardError['reason']) => new BoardError({ reason })

const reserve = Effect.fnUntraced(function* (
  sql: Sql,
  actor: BoardExecution,
  toolCallId: ToolCallId,
  proposal: Approved,
  command: string,
) {
  const {
    expansion: {
      objective,
      placements,
      command: { revision },
    },
  } = proposal

  yield* checkBoardBudget(sql, actor)

  const receipt = yield* advanceBoard(sql, { objective, revision })

  yield* recordBoardChange(sql, actor, command, receipt)

  for (const { target, title, create } of placements) {
    const request = create.inputId

    const [occupied] = yield* sql`
      SELECT 1 FROM threads WHERE id = ${target} OR origin_input = ${request}
      UNION ALL SELECT 1 FROM thread_starts WHERE id = ${target} OR origin_input = ${request}
      UNION ALL SELECT 1 FROM agent_thread_starts WHERE id = ${target} OR origin_input = ${request}
      UNION ALL SELECT 1 FROM thread_events WHERE thread_id = ${target}
    `

    if (occupied) {
      return yield* failure('Conflict')
    }

    yield* reserveInvitation(sql, request, { objective, member: target }, actor.threadId)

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

const replay = Effect.fnUntraced(function* (
  sql: Sql,
  actor: BoardExecution,
  expansion: BoardExpansion,
  command: string,
) {
  const saved = yield* recordedBoardChange(sql, actor, command, false)

  if (saved) {
    return saved
  }

  const [prior] = yield* sql<{ readonly operation: string }>`
    SELECT operation FROM board_peer_starts WHERE input_id=${expansion.placements[0].create.inputId}
  `

  if (!prior) {
    return
  }

  const receipt = yield* recordedBoardChange(
    sql,
    { ...actor, operation: prior.operation },
    command,
    false,
  )

  if (!receipt) {
    return yield* failure('Conflict')
  }

  yield* sql`INSERT INTO board_formation_replays(id,operation) VALUES (${actor.operation},${prior.operation})`

  return receipt
})

const matchingApproval = (actor: BoardExecution, objective: ObjectiveId, command: BoardStart) => {
  const { approval } = actor
  const expansion = approval?.expansion

  if (!expansion) {
    return Effect.succeed(undefined)
  }

  if (expansion.objective !== objective || !Equal.equals(expansion.command, command)) {
    return Effect.fail(failure('Conflict'))
  }

  return Effect.succeed({ ...approval, expansion })
}

const checkSlots = Effect.fnUntraced(function* (
  sql: Sql,
  objective: ObjectiveId,
  command: BoardStart,
  capacity: boolean,
) {
  const [full] = yield* sql`
    SELECT 1 FROM board_invitations WHERE objective=${objective}
    LIMIT 1 OFFSET ${boardLimits.starts - command.peers.length}
  `

  if (!capacity || full) {
    return yield* failure('Limit')
  }
})

const currentProposal = Effect.fnUntraced(function* (
  sql: Sql,
  actor: BoardExecution,
  objective: ObjectiveId,
  command: BoardStart,
  capacity: boolean,
  prepared: BoardExpansion | undefined,
) {
  const { goal, criteria, revision } = yield* accessObjective(sql, actor, objective)
  const audience = yield* boardAudience(sql, actor)

  if (!audience || command.revision !== revision) {
    return yield* failure('Changed')
  }

  yield* checkSlots(sql, objective, command, capacity)

  if (!prepared) {
    return { _tag: 'Prepare' as const, objective, audience }
  }

  const expansion = yield* Schema.decodeUnknownEffect(BoardExpansion)(prepared)

  if (
    expansion.objective !== objective ||
    !Equal.equals(expansion.command, command) ||
    expansion.placements.some(
      ({ create }) => create.project !== audience.project || create.group !== audience.group,
    )
  ) {
    return yield* failure('Conflict')
  }

  if (actor.peerDecision && !revisesPeers(actor.peerDecision, expansion, audience)) {
    return yield* failure('Conflict')
  }

  return yield* proposeTeam(sql, actor, { goal, criteria }, audience, expansion)
})

const saveApproved = Effect.fnUntraced(function* (
  sql: Sql,
  actor: BoardExecution,
  toolCallId: ToolCallId,
  proposal: Approved,
  capacity: boolean,
) {
  const { expansion, audience } = proposal
  const { objective, command, placements } = expansion
  const operation = JSON.stringify(['StartPeers', proposal])
  const previous = yield* replay(sql, actor, expansion, operation)

  if (!previous) {
    const latest = yield* boardAudience(sql, actor)

    if (!Equal.equals(audience, latest)) {
      return yield* failure('Changed')
    }

    yield* checkSlots(sql, objective, command, capacity)
  }

  const receipt = previous ?? (yield* reserve(sql, actor, toolCallId, proposal, operation))

  const dispatches = yield* Effect.forEach(placements, ({ target, create }) =>
    savedDispatch(
      sql,
      actor,
      { objective, member: target, revision: command.revision },
      { ...receipt, inputId: create.inputId },
    ),
  )

  return { _tag: 'Saved' as const, receipt, dispatches }
})

export const expandBoard = Effect.fnUntraced(function* (
  sql: Sql,
  actor: BoardExecution,
  objective: ObjectiveId,
  toolCallId: ToolCallId,
  command: BoardStart,
  capacity: boolean,
  prepared?: BoardExpansion,
) {
  const current = yield* accessObjective(sql, actor, objective)

  if (
    current.paused ||
    current.origin !== actor.threadId ||
    actor.peerDecision?.action === 'Declined'
  ) {
    return yield* failure('Denied')
  }

  const approval = yield* matchingApproval(actor, objective, command)

  return approval
    ? yield* saveApproved(sql, actor, toolCallId, approval, capacity)
    : yield* currentProposal(sql, actor, objective, command, capacity, prepared)
})
