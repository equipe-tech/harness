import { planningOrigin } from '@harness/agent-loop/run-authority'
import type { PlanningOrigin } from '@harness/agent-loop/run-authority'
import { projectStaleWork, workerInput } from '@harness/agent-loop/task-delegation'
import {
  openCommandSessions,
  recoverCells,
  recoveryEvents,
} from '@harness/agent-loop/thread-projections'
import { projectRunTasks } from '@harness/agent-loop/thread-status'
import type { ThreadStore } from '@harness/agent-loop/thread-store'
import type { ToolCallIdentity } from '@harness/agent-loop/tool-registry'
import { BoardError } from '@harness/contracts/board'
import type { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import type { NestedToolCall, ThreadEvent } from '@harness/contracts/thread-event'
import type { ThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Effect, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'

import { jsonDigest } from './json-digest.ts'

type MissingReceipt = {
  readonly worker: ThreadId
  readonly inputId: InputId
  readonly sequence: number
}

export type BoardExecution = PlanningOrigin & {
  readonly threadId: ThreadId
  readonly runId: RunId
  readonly operation: string
  readonly sequence: number
  readonly outstanding: boolean
  readonly missing?: ReadonlyArray<MissingReceipt>
}

const inputReceipt = (events: ReadonlyArray<ThreadEvent>, inputId: InputId) =>
  events.filter((event) => 'inputId' in event && event.inputId === inputId)

const startsBackground = Schema.is(Schema.Struct({ action: Schema.Literal('start') }))

const launchesCommand = ({ name, arguments: args }: NestedToolCall) =>
  name === 'exec_command' || (name === 'background_command' && startsBackground(args))

const interruptedCommand = (events: ReadonlyArray<ThreadEvent>, runId: RunId) => {
  const interrupted = new Set(
    events.flatMap((event) =>
      event._tag === 'ToolCallFinished' &&
      event.runId === runId &&
      event.nested &&
      event.outcome._tag === 'InterruptedByRestart'
        ? [event.toolCallId]
        : [],
    ),
  )

  return (
    interrupted.size > 0 &&
    events.some(
      (event) =>
        event._tag === 'ToolCallStarted' &&
        event.runId === runId &&
        event.nested &&
        interrupted.has(event.toolCallId) &&
        launchesCommand(event.nested),
    )
  )
}

const workerRunEnded = (
  events: ReadonlyArray<ThreadEvent>,
  taken: Extract<ThreadEvent, { _tag: 'InputAccepted' | 'QuestionAnswered' }>,
) => {
  const ends = events.filter(
    (event) =>
      (event._tag === 'RunEnded' || event._tag === 'RunCancelled') && event.runId === taken.runId,
  )

  return (
    ends.length === 1 &&
    ends[0] !== undefined &&
    ends[0].sequence > taken.sequence &&
    !interruptedCommand(events, taken.runId) &&
    !events.some(
      (event) =>
        event._tag === 'CommandSessionClosed' &&
        event.sequence > taken.sequence &&
        event.reason === 'Lost',
    )
  )
}

const settledWorkerInput = (
  events: ReadonlyArray<ThreadEvent>,
  receipt: ReadonlyArray<ThreadEvent>,
) => {
  const [first, last] = receipt

  if (receipt.length === 1 && first?._tag === 'QuestionAnswered') {
    return workerRunEnded(events, first)
  }

  if (receipt.length !== 2 || first?._tag !== 'InputQueued' || !last) {
    return false
  }

  return (
    last._tag === 'InputWithdrawn' ||
    (last._tag === 'InputAccepted' && workerRunEnded(events, last))
  )
}

const uniqueWorkerInput = (
  events: ReadonlyArray<ThreadEvent>,
  worker: ThreadId,
  inputId: InputId,
) =>
  events.filter(
    (event) =>
      (event._tag === 'TaskDelegated' || event._tag === 'WorkerMessaged') &&
      event.worker === worker &&
      workerInput(event).inputId === inputId,
  ).length === 1

const pendingEffects = (events: ReadonlyArray<ThreadEvent>, owner?: ToolCallIdentity) =>
  openCommandSessions(events).size > 0 ||
  recoverCells(events).length > 0 ||
  recoveryEvents(events).some(
    (call) => call.nested || call.runId !== owner?.runId || call.toolCallId !== owner.toolCallId,
  )

const unsettledWorker = (events: ReadonlyArray<ThreadEvent>) => {
  const stale = projectStaleWork(events, [])

  return stale.run !== undefined || stale.inputs.length > 0 || pendingEffects(events)
}

const boardWork = (
  events: ReadonlyArray<ThreadEvent>,
  identity: ToolCallIdentity,
  authority: ThreadAuthority,
) => {
  const { open, closed } = projectRunTasks(events, identity.runId)
  const calls = closed.flatMap((task) => task.calls.map(workerInput))
  const running = () => calls.some(({ worker }) => authority.running.has(worker))

  const pending =
    open.length > 0 ||
    pendingEffects(events, identity) ||
    interruptedCommand(events, identity.runId) ||
    running()

  return { calls, running, pending }
}

const pendingWorkers = Effect.fnUntraced(
  function* (
    store: ThreadStore['Service'],
    events: ReadonlyArray<ThreadEvent>,
    closed: ReadonlyArray<ReturnType<typeof workerInput>>,
    missing: Array<MissingReceipt>,
  ) {
    for (const [worker, calls] of Map.groupBy(closed, (call) => call.worker)) {
      const history = yield* store.read(worker)

      if (unsettledWorker(history)) {
        return true
      }

      for (const { inputId } of calls) {
        if (!uniqueWorkerInput(events, worker, inputId)) {
          return true
        }

        const receipt = inputReceipt(history, inputId)

        if (!receipt.length) {
          missing.push({ worker, inputId, sequence: history.at(-1)?.sequence ?? 0 })
        } else if (!settledWorkerInput(history, receipt)) {
          return true
        }
      }
    }

    return false
  },
  Effect.orElseSucceed(() => true),
)

export const checkWorkerWithdrawals = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  actor: BoardExecution,
) {
  if (!actor.missing) {
    return
  }

  const [unconfirmed] = yield* sql`
    SELECT 1 FROM json_each(${JSON.stringify(actor.missing)}) call
    WHERE NOT EXISTS (
      SELECT 1 FROM board_worker_withdrawals
      WHERE thread_id = ${actor.threadId} AND run_id = ${actor.runId}
        AND worker = json_extract(call.value, '$.worker')
        AND input_id = json_extract(call.value, '$.inputId')
    ) OR COALESCE((
      SELECT MAX(sequence) FROM thread_events WHERE thread_id = json_extract(call.value, '$.worker')
    ), 0) <> json_extract(call.value, '$.sequence')
    LIMIT 1
  `

  if (unconfirmed || actor.outstanding) {
    return yield* new BoardError({ reason: 'Busy' })
  }
})

export const makeBoardExecution = (store: ThreadStore['Service'], authority: ThreadAuthority) =>
  Effect.fnUntraced(function* (
    identity: ToolCallIdentity,
  ): Effect.fn.Return<BoardExecution, BoardError> {
    const { threadId, runId, toolCallId, nested } = identity

    const events = yield* store
      .read(threadId)
      .pipe(Effect.mapError(() => new BoardError({ reason: 'Unavailable' })))

    const latest = events.at(-1)

    if (!latest || !authority.running.has(threadId)) {
      return yield* new BoardError({ reason: 'Denied' })
    }

    const origin = planningOrigin(events, threadId, runId)

    if (!origin) {
      return yield* new BoardError({ reason: 'Denied' })
    }

    const work = boardWork(events, identity, authority)
    const missing: Array<MissingReceipt> = []

    const pending = work.pending || (yield* pendingWorkers(store, events, work.calls, missing))

    return {
      ...origin,
      threadId,
      runId,
      operation: jsonDigest([
        threadId,
        runId,
        toolCallId,
        ...(nested ? [nested.cellId, nested.line] : []),
      ]),
      sequence: latest.sequence,
      ...(missing.length > 0 && { missing }),
      get outstanding() {
        return pending || work.running()
      },
    }
  })
