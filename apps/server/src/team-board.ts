import {
  serverDatabase,
  threadDatabaseWriter,
  WriterOperation,
} from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import type { ToolCallIdentity } from '@harness/agent-loop/tool-registry'
import {
  BoardError,
  BoardGoal,
  BoardInvitation,
  BoardInvite,
  BoardMemberWork,
  BoardMutation,
  BoardPlan,
  BoardRecover,
  BoardReview,
  BoardStart,
  BoardWait,
} from '@harness/contracts/board'
import type {
  BoardExpansion,
  BoardReceipt,
  BoardTaskId,
  ObjectiveId,
} from '@harness/contracts/board'
import type { InputId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import type { ThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, Layer, Schema } from 'effect'
import { SqlClient } from 'effect/sql'

import { boardAudience, BoardDirection, guardBoardRun, openObjective } from './board-access.ts'
import { recoverSuspendedAttempt } from './board-attempt-recovery.ts'
import { dispatchPeer, savedDispatch } from './board-dispatch.ts'
import { boardWriterFailure, makeBoardExecution } from './board-execution.ts'
import type { BoardExecution } from './board-execution.ts'
import { expandBoard } from './board-expansion.ts'
import {
  applyBoardMutation,
  checkBoardBudget,
  recordBoardChange,
  recordedBoardChange,
  reserveMember,
} from './board-journal.ts'
import { proposeTeam } from './board-proposal.ts'
import { boardSnapshot, reviewObjective } from './board-review.ts'
import { installBoardSchema } from './board-schema.ts'
import { parkBoardWait, resumeBoardWait } from './board-waits.ts'
import type { BoardChange } from './thread-changes.ts'

type Cancellation = {
  readonly threadId: ThreadId
  readonly inputId: InputId
  readonly objective: ObjectiveId
  readonly task: BoardTaskId
  readonly revision: number
}

const invalid = () => new BoardError({ reason: 'InvalidInput' })

const decoded = <A>(schema: Schema.Codec<A, unknown>, input: unknown) =>
  Schema.decodeUnknownEffect(schema, { onExcessProperty: 'error' })(input).pipe(
    Effect.mapError(invalid),
  )

const translate = (error: unknown) =>
  error instanceof BoardError ? error : new BoardError({ reason: 'Unavailable' })

const cancellationConfirmed = (
  actor: BoardExecution,
  input: BoardMutation,
  approval?: Cancellation,
) =>
  actor.kind === 'User' &&
  approval?.inputId === actor.inputId &&
  approval.threadId === actor.threadId &&
  approval.objective === input.objective &&
  approval.revision === input.revision &&
  input.action._tag === 'Cancel' &&
  approval.task === input.action.task

const saveChange = Effect.fnUntraced(function* <E>(
  sql: SqlClient.SqlClient,
  actor: BoardExecution,
  command: string,
  change: Effect.Effect<BoardReceipt, E>,
  policy: 'Change' | 'Open' | 'Settle' = 'Change',
) {
  const saved = yield* recordedBoardChange(sql, actor, command, policy === 'Open')

  if (saved) {
    return saved
  }

  if (policy !== 'Settle') {
    yield* checkBoardBudget(sql, actor)
  }

  const receipt = yield* change

  return yield* recordBoardChange(sql, actor, command, receipt)
})

const boundObjective = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  actor: BoardExecution,
) {
  const [binding] = yield* sql<{ readonly objective: ObjectiveId }>`
    SELECT objective FROM board_runs
    WHERE thread_id = ${actor.threadId} AND run_id = ${actor.runId}
      AND input_id = ${actor.inputId} AND revoked = 0
  `

  return binding?.objective
})

const differentGoal = (goal: BoardGoal, approval: BoardGoal) =>
  approval.goal !== goal.goal || approval.criteria !== goal.criteria

const formationDecision = (actor: BoardExecution) =>
  actor.approval?.expansion ? actor.formation : actor.approval

const userDirection = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  actor: BoardExecution,
  goal: BoardGoal,
) {
  if (actor.kind !== 'User') {
    return yield* new BoardError({ reason: 'Denied' })
  }

  const { threadId, inputId } = actor
  const approval = formationDecision(actor)

  if (approval && differentGoal(goal, approval)) {
    return yield* new BoardError({ reason: 'Conflict' })
  }

  if (!approval && !(yield* boundObjective(sql, actor))) {
    const audience = yield* boardAudience(sql, actor)

    if (audience) {
      return yield* proposeTeam(sql, actor, goal, audience)
    }
  }

  return { threadId, inputId, audience: approval?.audience ?? null }
})

const saveMutation = (
  sql: SqlClient.SqlClient,
  actor: BoardExecution,
  input: BoardMutation,
  approval?: Cancellation,
) => {
  const approved = cancellationConfirmed(actor, input, approval)

  return saveChange(
    sql,
    actor,
    JSON.stringify(['Mutate', input, approved]),
    applyBoardMutation(sql, actor, input, approved),
    'attempt' in input.action ? 'Settle' : 'Change',
  )
}

export const makeTeamBoard = Effect.fnUntraced(function* (
  database: string,
  authority: ThreadAuthority,
  changed: (change: BoardChange) => Effect.Effect<void> = () => Effect.void,
) {
  const store = Context.get(yield* Layer.build(ThreadStore.sqlite(database)), ThreadStore)
  const sql = Context.get(yield* Layer.build(threadDatabaseWriter(database)), SqlClient.SqlClient)

  yield* installBoardSchema(sql)

  const resident = yield* serverDatabase(database)
  const execution = makeBoardExecution(store, authority)

  const transaction = <A, E>(
    identity: ToolCallIdentity,
    run: (actor: BoardExecution) => Effect.Effect<A, E>,
    operation: 'Room' | 'SQL' | 'Wait' = 'Room',
  ) =>
    execution(identity).pipe(
      Effect.flatMap((actor) =>
        sql
          .withTransaction(
            Effect.gen(function* () {
              yield* guardBoardRun(sql, actor, operation === 'Wait')

              if (!authority.running.has(actor.threadId)) {
                return yield* new BoardError({ reason: 'Denied' })
              }

              return yield* run(actor)
            }),
          )
          .pipe(
            Effect.provideService(WriterOperation, operation === 'Wait' ? 'SQL' : operation),
            boardWriterFailure,
          ),
      ),
      Effect.mapError(translate),
    )

  const written = (actor: BoardExecution) =>
    sql.afterCommit(Effect.sync(() => resident?.notifyHistory(actor.threadId)))

  const parkBoard = (
    identity: ToolCallIdentity,
    wait: BoardWait,
    end: Extract<ThreadEventData, { _tag: 'ResponseEnded' }>,
  ) =>
    transaction(
      identity,
      Effect.fnUntraced(function* (actor) {
        const objective = yield* boundObjective(sql, actor)

        if (!objective) {
          return yield* new BoardError({ reason: 'Denied' })
        }

        yield* parkBoardWait(sql, actor, identity, objective, yield* decoded(BoardWait, wait), end)

        yield* written(actor)

        yield* sql.afterCommit(changed({ objective }))
      }),
      'Wait',
    )

  const review = (
    identity: ToolCallIdentity,
    input: BoardReview,
    end: Extract<ThreadEventData, { _tag: 'ResponseEnded' }>,
  ) =>
    transaction(
      identity,
      Effect.fnUntraced(function* (actor) {
        const objective = yield* boundObjective(sql, actor)

        if (!objective) {
          return yield* new BoardError({ reason: 'Denied' })
        }

        const deliveryId = yield* reviewObjective(
          sql,
          actor,
          identity,
          objective,
          yield* decoded(BoardReview, input),
          end,
        )

        yield* written(actor)

        yield* sql.afterCommit(changed({ objective }))

        return deliveryId
      }),
      'Wait',
    )

  const resumeBoard = (identity: ToolCallIdentity) =>
    transaction(
      identity,
      Effect.fnUntraced(function* (actor) {
        const admitted = yield* resumeBoardWait(sql, actor, identity)

        if (admitted) {
          yield* written(actor)

          yield* sql.afterCommit(changed({ thread: actor.threadId }))
        } else {
          const [cancelled] = yield* sql`
            SELECT 1 FROM board_waits WHERE operation=${actor.operation} AND settled=0 AND state='Cancelled'
          `

          if (cancelled) {
            yield* sql.afterCommit(changed({ thread: actor.threadId }))
          }
        }

        return admitted
      }),
      'Wait',
    )

  const form = (identity: ToolCallIdentity, goal: BoardGoal, direction?: BoardDirection) =>
    transaction(
      identity,
      Effect.fnUntraced(function* (actor) {
        const validated = yield* decoded(BoardGoal, goal)

        const consent = yield* direction === undefined
          ? userDirection(sql, actor, validated)
          : decoded(BoardDirection, direction)

        if ('_tag' in consent) {
          return consent
        }

        const receipt = yield* saveChange(
          sql,
          actor,
          JSON.stringify(['Open', validated, consent]),
          openObjective(sql, actor, validated, consent),
          'Open',
        )

        return { _tag: 'Opened' as const, receipt }
      }),
    )

  const open = (identity: ToolCallIdentity, goal: BoardGoal, direction: BoardDirection) =>
    form(identity, goal, direction).pipe(
      Effect.flatMap((reply) =>
        reply._tag === 'Opened' ? Effect.succeed(reply.receipt) : Effect.fail(invalid()),
      ),
    )

  const invite = (identity: ToolCallIdentity, invitation: BoardInvitation) =>
    transaction(
      identity,
      Effect.fnUntraced(function* (actor) {
        const validated = yield* decoded(BoardInvitation, invitation)

        const receipt = yield* saveChange(
          sql,
          actor,
          JSON.stringify(['Invite', validated]),
          reserveMember(sql, actor, validated),
        )

        if (!receipt.inputId) {
          return yield* new BoardError({ reason: 'Unavailable' })
        }

        return { ...receipt, inputId: receipt.inputId }
      }),
    )

  const invitePeer = (identity: ToolCallIdentity, args: Schema.Json, capacity: boolean) =>
    transaction(
      identity,
      Effect.fnUntraced(function* (actor) {
        const objective = yield* boundObjective(sql, actor)

        if (identity.nested || actor.kind !== 'User' || !objective) {
          return yield* new BoardError({ reason: 'Denied' })
        }

        const input = { objective, ...(yield* decoded(BoardInvite, args)) }

        const [member] = yield* sql`
          SELECT 1 FROM board_objectives o JOIN room_members m ON m.room = o.room
          JOIN threads t ON t.id = m.thread_id
          WHERE o.id = ${objective} AND o.origin = ${actor.threadId} AND o.paused = 0
            AND t.id = ${input.member} AND t.read_only = 0
            AND NOT EXISTS (SELECT 1 FROM thread_starts WHERE id = t.id)
        `

        if (!member) {
          return yield* new BoardError({ reason: 'Denied' })
        }

        const receipt = yield* saveChange(
          sql,
          actor,
          JSON.stringify(['InvitePeer', input]),
          dispatchPeer(sql, actor, input, identity.toolCallId, capacity),
        )

        const dispatch = yield* savedDispatch(sql, actor, input, receipt)

        yield* written(actor)

        return dispatch
      }),
      'SQL',
    )

  const mutate = (identity: ToolCallIdentity, request: BoardMutation, approval?: Cancellation) =>
    transaction(
      identity,
      Effect.fnUntraced(function* (actor) {
        const input = yield* decoded(BoardMutation, request)

        const receipt = yield* saveMutation(sql, actor, input, approval)

        yield* sql.afterCommit(changed({ objective: input.objective }))

        return receipt
      }),
    )

  const planning = (identity: ToolCallIdentity, plan?: Schema.Json, work = false) =>
    transaction(
      identity,
      Effect.fnUntraced(function* (actor) {
        const objective = yield* boundObjective(sql, actor)

        if (!objective) {
          return yield* new BoardError({ reason: 'Denied' })
        }

        if (plan === undefined) {
          return yield* boardSnapshot(sql, actor, objective)
        }

        const input = yield* work ? decoded(BoardMemberWork, plan) : decoded(BoardPlan, plan)

        const receipt = yield* saveMutation(sql, actor, { ...input, objective })

        yield* sql.afterCommit(changed({ objective }))

        return receipt
      }),
    )

  const recoverAttempt = (identity: ToolCallIdentity, command: BoardRecover) =>
    transaction(
      identity,
      Effect.fnUntraced(function* (actor) {
        const objective = yield* boundObjective(sql, actor)

        if (identity.nested || actor.kind !== 'User' || !objective) {
          return yield* new BoardError({ reason: 'Denied' })
        }

        const input = yield* decoded(BoardRecover, command)

        const result = yield* recoverSuspendedAttempt(sql, authority, actor, objective, input)

        if (result._tag === 'Opened') {
          yield* sql.afterCommit(changed({ objective }))
        }

        return result
      }),
    )

  const startPeers = (
    identity: ToolCallIdentity,
    command: BoardStart,
    capacity: boolean,
    prepared?: BoardExpansion,
  ) =>
    transaction(
      identity,
      Effect.fnUntraced(function* (actor) {
        const objective = yield* boundObjective(sql, actor)

        if (identity.nested || actor.kind !== 'User' || !objective) {
          return yield* new BoardError({ reason: 'Denied' })
        }

        const result = yield* expandBoard(
          sql,
          actor,
          objective,
          identity.toolCallId,
          yield* decoded(BoardStart, command),
          capacity,
          prepared,
        )

        if (result._tag === 'Saved') {
          yield* written(actor)
        }

        return result
      }),
      'SQL',
    )

  return {
    parkBoard,
    resumeBoard,
    review,

    recoverAttempt,
    startPeers,
    open,
    openTeam: (identity: ToolCallIdentity, goal: BoardGoal) => form(identity, goal),
    planning,
    invite,
    invitePeer,
    mutate,
    audience: (identity: ToolCallIdentity) =>
      transaction(identity, (actor) => boardAudience(sql, actor)),
    read: (identity: ToolCallIdentity, objective: ObjectiveId) =>
      transaction(identity, (actor) => boardSnapshot(sql, actor, objective)),
  }
})
