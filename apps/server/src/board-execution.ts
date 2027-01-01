import { callKey } from '@harness/agent-loop/cell-collection'
import { invitationRun, planningOrigin } from '@harness/agent-loop/run-authority'
import type { PlanningOrigin } from '@harness/agent-loop/run-authority'
import { queuedInvitationReports } from '@harness/agent-loop/run-cancellation'
import { projectStaleWork, workerInput } from '@harness/agent-loop/task-delegation'
import {
  openCommandSessions,
  recoverCells,
  recoveryEvents,
  submittedInput,
} from '@harness/agent-loop/thread-projections'
import { projectRunTasks, projectThreadRun } from '@harness/agent-loop/thread-status'
import { readSavedHistory } from '@harness/agent-loop/thread-store'
import type { ThreadStore } from '@harness/agent-loop/thread-store'
import type { ToolCallIdentity } from '@harness/agent-loop/tool-registry'
import { BoardError } from '@harness/contracts/board'
import type { BoardRecovery } from '@harness/contracts/board'
import type { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import type { NestedToolCall, ThreadEvent } from '@harness/contracts/thread-event'
import type { ThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Effect, Equal, Schema } from 'effect'
import type { Cause } from 'effect'
import { SqlError } from 'effect/sql'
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
  readonly invitation?: NonNullable<ReturnType<typeof invitationRun>>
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

const listsCommands = Schema.is(Schema.Struct({ action: Schema.Literal('list') }))

const readOnlyCall = (call: NestedToolCall | undefined) =>
  call?.name === 'read' || (call?.name === 'background_command' && listsCommands(call.arguments))

const unconfirmedCalls = (history: ReadonlyArray<ThreadEvent>) => {
  const started = new Map<string, NestedToolCall | undefined>()

  for (const event of history) {
    if (event._tag === 'ToolCallStarted') {
      started.set(callKey(event.runId, event.toolCallId, event.nested?.cellId), event.nested)
    } else if (event._tag === 'ToolCallFinished') {
      const key = callKey(event.runId, event.toolCallId, event.nested?.cellId)

      const interrupted =
        event.outcome._tag === 'InterruptedByRestart' || event.outcome._tag === 'Cancelled'

      if (interrupted && event.nested && !readOnlyCall(started.get(key))) {
        return true
      }

      started.delete(key)
    }
  }

  return started.size > 0
}

const uncertainEffects = (events: ReadonlyArray<ThreadEvent>, runId: RunId) => {
  const history = events.filter(
    (event) =>
      'runId' in event &&
      event.runId === runId &&
      event._tag !== 'RunEnded' &&
      event._tag !== 'RunCancelled',
  )

  return (
    recoverCells(history).length > 0 ||
    history.some((event) => event._tag === 'CellOutputLost') ||
    unconfirmedCalls(history)
  )
}

const runEnded = (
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
    !uncertainEffects(events, taken.runId) &&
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
    return runEnded(events, first)
  }

  if (receipt.length !== 2 || first?._tag !== 'InputQueued' || !last) {
    return false
  }

  return last._tag === 'InputWithdrawn' || (last._tag === 'InputAccepted' && runEnded(events, last))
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

const delegatedWork = (events: ReadonlyArray<ThreadEvent>, runId: RunId) => {
  const { open, closed } = projectRunTasks(events, runId)

  return { pending: open.length > 0, calls: closed.flatMap((task) => task.calls.map(workerInput)) }
}

const boardWork = (
  events: ReadonlyArray<ThreadEvent>,
  runId: RunId,
  authority: ThreadAuthority,
  identity: ToolCallIdentity,
) => {
  const { pending: delegated, calls } = delegatedWork(events, runId)
  const running = () => calls.some(({ worker }) => authority.running.has(worker))

  const pending =
    delegated || pendingEffects(events, identity) || interruptedCommand(events, runId) || running()

  return { calls, running, pending }
}

const pendingWorkers = Effect.fnUntraced(
  function* <E>(
    read: (thread: ThreadId) => Effect.Effect<ReadonlyArray<ThreadEvent>, E>,
    events: ReadonlyArray<ThreadEvent>,
    closed: ReadonlyArray<ReturnType<typeof workerInput>>,
    missing: Array<MissingReceipt>,
  ) {
    for (const [worker, calls] of Map.groupBy(closed, (call) => call.worker)) {
      const history = yield* read(worker)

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

type Settlement = Pick<BoardExecution, 'threadId' | 'runId' | 'missing'>

export const checkWorkerWithdrawals = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  actor: Settlement,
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

  if (unconfirmed) {
    return yield* new BoardError({ reason: 'Busy' })
  }
})

type Acceptance = Extract<ThreadEvent, { _tag: 'InputAccepted' }>

const attemptRuns = (
  events: ReadonlyArray<ThreadEvent>,
  taken: Acceptance,
  objective: BoardRecovery['objective'],
) => {
  const input = submittedInput(events, taken.inputId)

  if (input?._tag !== 'InputQueued') {
    return
  }

  const { origin } = input

  if (!origin?.invitation) {
    return [taken]
  }

  if (
    origin.kind !== 'Request' ||
    origin.invitation !== objective ||
    queuedInvitationReports(events, origin.thread, origin).length > 0
  ) {
    return
  }

  const inputs = new Set(
    events.flatMap((event) =>
      event._tag === 'InputQueued' && Equal.equals(event.origin, origin) ? [event.inputId] : [],
    ),
  )

  const reports = events.filter(
    (event): event is Acceptance =>
      event._tag === 'InputAccepted' &&
      event.sequence > taken.sequence &&
      inputs.has(event.inputId),
  )

  return [taken, ...reports]
}

const suspendedOwner = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  { task, objective, member, run, attempt }: BoardRecovery,
) {
  const [owner] = yield* sql<{ readonly inputId: InputId }>`
    SELECT b.input_id AS inputId FROM board_tasks t
    JOIN board_runs b ON b.thread_id = t.owner AND b.objective = t.objective
    JOIN board_operations p ON p.actor = b.thread_id AND p.run_id = b.run_id AND p.objective = b.objective
    WHERE t.id = ${task} AND t.objective = ${objective} AND t.owner = ${member} AND b.run_id = ${run}
      AND 'attempt:' || p.id = ${attempt}
      AND json_extract(p.command,'$[1].action._tag') = 'Claim'
      AND json_extract(p.receipt,'$.task') = t.id AND json_extract(p.receipt,'$.attempt') = ${attempt}
  `

  if (!owner) {
    return yield* new BoardError({ reason: 'NotOwner' })
  }

  const events = yield* readSavedHistory(sql)(member)
  const taken = events.find((event) => event._tag === 'InputAccepted' && event.runId === run)

  if (taken?._tag !== 'InputAccepted' || taken.inputId !== owner.inputId) {
    return yield* new BoardError({ reason: 'Busy' })
  }

  const runs = attemptRuns(events, taken, objective)
  const active = projectThreadRun(events).runId

  if (!runs || runs.some(({ runId }) => runId === active) || pendingEffects(events)) {
    return yield* new BoardError({ reason: 'Busy' })
  }

  return { runs, events }
})

const settledRunWorkers = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  member: ThreadId,
  events: ReadonlyArray<ThreadEvent>,
  history: ReadonlyArray<ThreadEvent>,
  taken: Acceptance,
) {
  if (!runEnded(history, taken)) {
    return yield* new BoardError({ reason: 'Busy' })
  }

  const { runId } = taken
  const work = delegatedWork(history, runId)
  const missing: Array<MissingReceipt> = []

  if (work.pending || (yield* pendingWorkers(readSavedHistory(sql), events, work.calls, missing))) {
    return yield* new BoardError({ reason: 'Busy' })
  }

  if (missing.length) {
    yield* checkWorkerWithdrawals(sql, { threadId: member, runId, missing })
  }

  return work.calls.map(({ worker }) => worker)
})

export const verifySuspendedWork = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  authority: ThreadAuthority,
  target: BoardRecovery,
) {
  const { member } = target
  const { events, runs } = yield* suspendedOwner(sql, target)
  const histories = Map.groupBy(events, (event) => ('runId' in event ? event.runId : undefined))
  const runIds = runs.map(({ runId }) => runId)

  const calls = yield* Effect.forEach(runs, (taken) => {
    const history = taken.runId === target.run ? events : (histories.get(taken.runId) ?? [])

    return settledRunWorkers(sql, member, events, history, taken)
  })

  const workers = calls.flat()

  const [pending] = yield* sql`
    SELECT 1 FROM background_waits
    WHERE (thread_id = ${member} AND run_id IN (SELECT value FROM json_each(${JSON.stringify(runIds)})))
      OR thread_id IN (SELECT value FROM json_each(${JSON.stringify(workers)}))
    LIMIT 1
  `

  if (
    pending ||
    authority.running.has(member) ||
    workers.some((worker) => authority.running.has(worker))
  ) {
    return yield* new BoardError({ reason: 'Busy' })
  }
})

export const boardWriterFailure = Effect.catchCauseIf(
  (cause: Cause.Cause<unknown>) =>
    cause.reasons.length > 0 &&
    cause.reasons.every((reason) => reason._tag === 'Die' && SqlError.isSqlError(reason.defect)),
  () => Effect.fail(new BoardError({ reason: 'Unavailable' })),
)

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

    const invitation = invitationRun(events, runId)
    const work = boardWork(events, runId, authority, identity)
    const missing: Array<MissingReceipt> = []

    const pending = work.pending || (yield* pendingWorkers(store.read, events, work.calls, missing))

    return {
      ...origin,
      ...(invitation && { invitation }),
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
