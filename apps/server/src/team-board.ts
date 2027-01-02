import {
  serverDatabase,
  threadDatabaseWriter,
  WriterOperation,
} from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import type { ToolCallIdentity } from '@harness/agent-loop/tool-registry'
import {
  BoardCriteria,
  BoardError,
  BoardInvite,
  BoardMemberPlan,
  BoardMemberWork,
  BoardOpening,
  BoardRecover,
  BoardReview,
  BoardStart,
  BoardWait,
  settlesAttempt,
} from '@harness/contracts/board'
import type { BoardExpansion, BoardReceipt } from '@harness/contracts/board'
import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import type { ThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, Layer, Schema } from 'effect'
import { SqlClient } from 'effect/sql'

import { guardBoardRun } from './board-access.ts'
import { recoverTask } from './board-attempt-recovery.ts'
import {
  checkMemberStopped,
  invitePeers,
  memberInvitations,
  savedDispatch,
} from './board-dispatch.ts'
import { boardWriterFailure, makeBoardExecution } from './board-execution.ts'
import type { BoardExecution } from './board-execution.ts'
import { expandBoard } from './board-expansion.ts'
import { formBoard } from './board-formation.ts'
import { applyGuarantee, changeGuarantee } from './board-guarantee.ts'
import {
  applyBoardAction,
  checkBoardBudget,
  recordBoardChange,
  recordedBoardChange,
} from './board-journal.ts'
import { boardSnapshot, reviewObjective } from './board-review.ts'
import { installBoardSchema } from './board-schema.ts'
import type { BoardActivity } from './board-settlement.ts'
import { parkBoardWait, resumeBoardWait } from './board-waits.ts'
import type { BoardChange } from './thread-changes.ts'

type Sql = SqlClient.SqlClient

const decoded = <A>(schema: Schema.Codec<A, unknown>, input: unknown) =>
  Schema.decodeUnknownEffect(schema, { onExcessProperty: 'error' })(input).pipe(
    Effect.mapError(() => new BoardError({ reason: 'InvalidInput' })),
  )

const translate = (error: unknown) =>
  error instanceof BoardError ? error : new BoardError({ reason: 'Unavailable' })

const saveChange = Effect.fnUntraced(function* <E>(
  sql: Sql,
  actor: BoardExecution,
  command: string,
  change: Effect.Effect<BoardReceipt, E>,
  policy: 'Change' | 'Settle' = 'Change',
) {
  const saved = yield* recordedBoardChange(sql, actor, command)

  if (saved) {
    return saved
  }

  if (policy !== 'Settle') {
    yield* checkBoardBudget(sql, actor)
  }

  return yield* recordBoardChange(sql, actor, command, yield* change)
})

const changeBoard = Effect.fnUntraced(function* (
  sql: Sql,
  actor: BoardExecution,
  input: unknown,
  work: boolean,
) {
  const { action } = yield* work ? decoded(BoardMemberWork, input) : decoded(BoardMemberPlan, input)

  return yield* saveChange(
    sql,
    actor,
    JSON.stringify(['Mutate', action]),
    action._tag === 'Guarantee'
      ? applyGuarantee(sql, actor, action)
      : applyBoardAction(sql, actor, action),
    settlesAttempt(action) ? 'Settle' : 'Change',
  )
})

export const makeTeamBoard = Effect.fnUntraced(function* (
  database: string,
  authority: ThreadAuthority,
  changed: (change: BoardChange) => Effect.Effect<void> = () => Effect.void,
  commandIds: BoardActivity['commandIds'] = () => Effect.succeed(undefined),
) {
  const store = Context.get(yield* Layer.build(ThreadStore.sqlite(database)), ThreadStore)
  const sql = Context.get(yield* Layer.build(threadDatabaseWriter(database)), SqlClient.SqlClient)

  yield* installBoardSchema(sql)

  const resident = yield* serverDatabase(database)
  const activity = { running: authority.running, commandIds }
  const execution = makeBoardExecution(store, activity)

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

  const announce = ({ objective }: Pick<BoardReceipt, 'objective'>) =>
    sql.afterCommit(changed({ objective }))

  const parkBoard = (
    identity: ToolCallIdentity,
    wait: BoardWait,
    end: Extract<ThreadEventData, { _tag: 'ResponseEnded' }>,
  ) =>
    transaction(
      identity,
      Effect.fnUntraced(function* (actor) {
        const board = yield* parkBoardWait(
          sql,
          actor,
          identity,
          yield* decoded(BoardWait, wait),
          end,
        )

        yield* written(actor)

        yield* announce(board)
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
        const sealed = yield* reviewObjective(
          sql,
          actor,
          identity,
          yield* decoded(BoardReview, input),
          end,
        )

        yield* written(actor)

        yield* announce(sealed)

        return sealed.deliveryId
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

  const openTeam = (identity: ToolCallIdentity, opening: BoardOpening) =>
    transaction(
      identity,
      Effect.fnUntraced(function* (actor) {
        const result = yield* formBoard(sql, actor, yield* decoded(BoardOpening, opening))

        if (result._tag === 'Opened') {
          yield* announce(result.receipt)
        }

        return result
      }),
    )

  const invite = (identity: ToolCallIdentity, command: BoardInvite, capacity: boolean) =>
    transaction(
      identity,
      Effect.fnUntraced(function* (actor) {
        if (identity.nested) {
          return yield* new BoardError({ reason: 'Denied' })
        }

        const input = yield* decoded(BoardInvite, command)
        const saving = JSON.stringify(['InvitePeers', input])
        const saved = yield* recordedBoardChange(sql, actor, saving)

        const invited =
          saved ?? (yield* invitePeers(sql, actor, input, identity.toolCallId, capacity))

        if ('_tag' in invited) {
          return invited
        }

        const receipt = saved ?? (yield* recordBoardChange(sql, actor, saving, invited))

        const dispatches = yield* Effect.forEach(
          memberInvitations(actor, receipt, input.members),
          (invitation) => savedDispatch(sql, actor, invitation),
        )

        yield* written(actor)

        return { _tag: 'Saved' as const, receipt, dispatches }
      }),
      'SQL',
    )

  const planning = (identity: ToolCallIdentity, plan?: Schema.Json, work = false) =>
    transaction(
      identity,
      Effect.fnUntraced(function* (actor) {
        if (plan === undefined) {
          return yield* boardSnapshot(sql, actor)
        }

        const receipt = yield* changeBoard(sql, actor, plan, work)

        yield* announce(receipt)

        return receipt
      }),
    )

  const confirmed = <A>(
    identity: ToolCallIdentity,
    schema: Schema.Codec<A, unknown>,
    command: A,
    change: (
      actor: BoardExecution,
      input: A,
    ) => ReturnType<typeof recoverTask> | ReturnType<typeof changeGuarantee>,
  ) =>
    transaction(
      identity,
      Effect.fnUntraced(function* (actor) {
        if (identity.nested) {
          return yield* new BoardError({ reason: 'Denied' })
        }

        const result = yield* change(actor, yield* decoded(schema, command))

        if (result._tag === 'Opened') {
          yield* announce(result.receipt)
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
        if (identity.nested) {
          return yield* new BoardError({ reason: 'Denied' })
        }

        const input = yield* decoded(BoardStart, command)

        const result = yield* expandBoard(
          sql,
          actor,
          identity.toolCallId,
          input,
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
    startPeers,
    openTeam,
    planning,
    invite,
    checkMemberStopped: (member: ThreadId) =>
      checkMemberStopped(sql, member).pipe(Effect.mapError(translate)),
    recoverAttempt: (identity: ToolCallIdentity, command: BoardRecover) =>
      confirmed(identity, BoardRecover, command, (actor, input) =>
        recoverTask(sql, activity, actor, input),
      ),
    changeCriteria: (identity: ToolCallIdentity, command: BoardCriteria) =>
      confirmed(identity, BoardCriteria, command, (actor, input) =>
        changeGuarantee(sql, actor, input),
      ),
  }
})
