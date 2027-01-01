import { coordinationScope, runInputs, writtenByUser } from '@harness/agent-loop/run-authority'
import type { CoordinationScope } from '@harness/agent-loop/run-authority'
import { exclusiveAgentRun } from '@harness/agent-loop/run-cancellation'
import { projectStaleWork, workerInput } from '@harness/agent-loop/task-delegation'
import { openCommandSessions } from '@harness/agent-loop/thread-projections'
import type { PendingInput } from '@harness/agent-loop/thread-projections'
import {
  projectPendingQuestion,
  projectRunTasks,
  projectThreadRun,
} from '@harness/agent-loop/thread-status'
import type { ThreadStore } from '@harness/agent-loop/thread-store'
import type { ToolCallIdentity } from '@harness/agent-loop/tool-registry'
import { BoardError } from '@harness/contracts/board'
import type { BoardProposal } from '@harness/contracts/board'
import type { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { ThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

import { confirmedTeam } from './board-proposal.ts'
import { jsonDigest } from './json-digest.ts'

type Origin =
  | { readonly kind: 'User'; readonly source: null }
  | { readonly kind: 'Invitation'; readonly source: ThreadId }

type MissingReceipt = {
  readonly worker: ThreadId
  readonly inputId: InputId
  readonly sequence: number
}

export type BoardExecution = Origin & {
  readonly approval?: BoardProposal
  readonly threadId: ThreadId
  readonly runId: RunId
  readonly inputId: InputId
  readonly operation: string
  readonly sequence: number
  readonly outstanding: boolean
  readonly missing?: ReadonlyArray<MissingReceipt>
}

const indirectPrefixes = ['room:', 'task:', 'message:']

const inputReceipt = (events: ReadonlyArray<ThreadEvent>, inputId: InputId) =>
  events.filter((event) => 'inputId' in event && event.inputId === inputId)

const acceptedOnce = (events: ReadonlyArray<ThreadEvent>, inputId: InputId) => {
  const receipt = inputReceipt(events, inputId)

  return (
    receipt.length === 2 &&
    receipt[0]?._tag === 'InputQueued' &&
    receipt[1]?._tag === 'InputAccepted'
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

const unsettledWorker = (events: ReadonlyArray<ThreadEvent>) => {
  const stale = projectStaleWork(events, [])

  return stale.run !== undefined || stale.inputs.length > 0 || openCommandSessions(events).size > 0
}

const boardWork = (
  events: ReadonlyArray<ThreadEvent>,
  runId: RunId,
  authority: ThreadAuthority,
) => {
  const { open, closed } = projectRunTasks(events, runId)
  const calls = closed.flatMap((task) => task.calls.map(workerInput))
  const running = () => calls.some(({ worker }) => authority.running.has(worker))
  const pending = open.length > 0 || openCommandSessions(events).size > 0 || running()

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

const admittedInput = (events: ReadonlyArray<ThreadEvent>, runId: RunId) => {
  const inputs = runInputs(events, runId)
  const [input] = inputs

  if (
    inputs.length !== 1 ||
    projectPendingQuestion(events, runId) ||
    input?._tag !== 'InputQueued' ||
    input.continuation ||
    input.background ||
    indirectPrefixes.some((prefix) => input.inputId.startsWith(prefix)) ||
    !acceptedOnce(events, input.inputId)
  ) {
    return
  }

  return input
}

const executionOrigin = (
  threadId: ThreadId,
  input: PendingInput,
  scope: CoordinationScope | undefined,
): Origin | undefined => {
  if (scope === 'Full' && writtenByUser(input)) {
    return { kind: 'User', source: null }
  }

  const { origin } = input

  if (
    scope === 'Notices' &&
    input.delivery === 'FollowUp' &&
    origin?.kind === 'Request' &&
    origin.request === input.inputId &&
    origin.thread !== threadId
  ) {
    return { kind: 'Invitation', source: origin.thread }
  }
}

const boardOrigin = (events: ReadonlyArray<ThreadEvent>, threadId: ThreadId, runId: RunId) => {
  const input = admittedInput(events, runId)
  const origin = input && executionOrigin(threadId, input, coordinationScope(events, runId))

  if (!input || !origin) {
    return
  }

  const { inputId } = input
  const consent = origin.kind === 'User' ? confirmedTeam(events, runId, inputId) : undefined
  const relevant = consent ? events.filter((event) => event !== consent.answer) : events

  if (exclusiveAgentRun(relevant, inputId, runId)) {
    return { ...origin, inputId, ...(consent && { approval: consent.proposal }) }
  }
}

export const makeBoardExecution = (store: ThreadStore['Service'], authority: ThreadAuthority) =>
  Effect.fnUntraced(function* ({
    threadId,
    runId,
    toolCallId,
    nested,
  }: ToolCallIdentity): Effect.fn.Return<BoardExecution, BoardError> {
    const events = yield* store
      .read(threadId)
      .pipe(Effect.mapError(() => new BoardError({ reason: 'Unavailable' })))

    const latest = events.at(-1)

    if (!latest || !authority.running.has(threadId) || projectThreadRun(events).runId !== runId) {
      return yield* new BoardError({ reason: 'Denied' })
    }

    const origin = boardOrigin(events, threadId, runId)

    if (!origin) {
      return yield* new BoardError({ reason: 'Denied' })
    }

    const work = boardWork(events, runId, authority)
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
