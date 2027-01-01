import { threadDatabaseWriter, WriterOperation } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import type { ToolCallIdentity } from '@harness/agent-loop/tool-registry'
import {
  BoardError,
  BoardGoal,
  BoardInvitation,
  BoardMutation,
  BoardSnapshot,
} from '@harness/contracts/board'
import type { BoardReceipt, BoardTaskId, ObjectiveId } from '@harness/contracts/board'
import type { InputId, ThreadId } from '@harness/contracts/ids'
import type { ThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, Layer, Schema } from 'effect'
import { SqlClient } from 'effect/sql'

import {
  accessObjective,
  boardAudience,
  BoardDirection,
  guardBoardRun,
  openObjective,
} from './board-access.ts'
import { makeBoardExecution } from './board-execution.ts'
import type { BoardExecution } from './board-execution.ts'
import {
  applyBoardMutation,
  checkBoardBudget,
  recordBoardChange,
  recordedBoardChange,
  reserveMember,
  savedBoardTasks,
} from './board-journal.ts'
import { installBoardSchema } from './board-schema.ts'
import { readyBoardTasks } from './board-tasks.ts'

type Cancellation = {
  readonly threadId: ThreadId
  readonly inputId: InputId
  readonly objective: ObjectiveId
  readonly task: BoardTaskId
  readonly revision: number
}

const invalid = () => new BoardError({ reason: 'InvalidInput' })

const decoded = <A>(schema: Schema.Codec<A, unknown>, input: A) =>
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

const snapshot = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  actor: BoardExecution,
  objective: ObjectiveId,
) {
  const { revision, origin, goal, criteria, paused } = yield* accessObjective(sql, actor, objective)
  const tasks = yield* savedBoardTasks(sql, objective)

  return yield* Schema.decodeUnknownEffect(BoardSnapshot)({
    objective,
    revision,
    origin,
    goal,
    criteria,
    tasks,
    paused: paused === 1,
    ready: paused ? [] : readyBoardTasks(tasks),
  })
})

export const makeTeamBoard = Effect.fnUntraced(function* (
  database: string,
  authority: ThreadAuthority,
) {
  const store = Context.get(yield* Layer.build(ThreadStore.sqlite(database)), ThreadStore)
  const sql = Context.get(yield* Layer.build(threadDatabaseWriter(database)), SqlClient.SqlClient)

  yield* installBoardSchema(sql)

  const execution = makeBoardExecution(store, authority)

  const transaction = <A, E>(
    identity: ToolCallIdentity,
    run: (actor: BoardExecution) => Effect.Effect<A, E>,
    operation: 'SQL' | 'Room' = 'Room',
  ) =>
    execution(identity).pipe(
      Effect.flatMap((actor) =>
        sql
          .withTransaction(
            Effect.gen(function* () {
              yield* guardBoardRun(sql, actor)

              if (!authority.running.has(actor.threadId)) {
                return yield* new BoardError({ reason: 'Denied' })
              }

              return yield* run(actor)
            }),
          )
          .pipe(Effect.provideService(WriterOperation, operation)),
      ),
      Effect.mapError(translate),
    )

  const open = (identity: ToolCallIdentity, goal: BoardGoal, direction: BoardDirection) =>
    transaction(
      identity,
      Effect.fnUntraced(function* (actor) {
        const validated = yield* decoded(BoardGoal, goal)
        const consent = yield* decoded(BoardDirection, direction)

        return yield* saveChange(
          sql,
          actor,
          JSON.stringify(['Open', validated, consent]),
          openObjective(sql, actor, validated, consent),
          'Open',
        )
      }),
      'SQL',
    ).pipe(
      Effect.tap(() => Layer.build(ThreadStore.sqlite(database)).pipe(Effect.scoped)),
      Effect.mapError(translate),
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

  const mutate = (identity: ToolCallIdentity, request: BoardMutation, approval?: Cancellation) =>
    transaction(
      identity,
      Effect.fnUntraced(function* (actor) {
        const input = yield* decoded(BoardMutation, request)
        const approved = cancellationConfirmed(actor, input, approval)

        return yield* saveChange(
          sql,
          actor,
          JSON.stringify(['Mutate', input, approved]),
          applyBoardMutation(sql, actor, input, approved),
          'attempt' in input.action ? 'Settle' : 'Change',
        )
      }),
    )

  return {
    open,
    invite,
    mutate,
    audience: (identity: ToolCallIdentity) =>
      transaction(identity, (actor) => boardAudience(sql, actor)),
    read: (identity: ToolCallIdentity, objective: ObjectiveId) =>
      transaction(identity, (actor) => snapshot(sql, actor, objective)),
  }
})
