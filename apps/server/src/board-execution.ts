import { coordinationScope, runInputs, writtenByUser } from '@harness/agent-loop/run-authority'
import type { CoordinationScope } from '@harness/agent-loop/run-authority'
import { exclusiveAgentRun } from '@harness/agent-loop/run-cancellation'
import {
  projectStaleWork,
  projectStoppedTasks,
  workerInput,
} from '@harness/agent-loop/task-delegation'
import { openCommandSessions } from '@harness/agent-loop/thread-projections'
import type { PendingInput } from '@harness/agent-loop/thread-projections'
import {
  projectOpenTasks,
  projectPendingQuestion,
  projectThreadRun,
} from '@harness/agent-loop/thread-status'
import type { ThreadStore } from '@harness/agent-loop/thread-store'
import type { ToolCallIdentity } from '@harness/agent-loop/tool-registry'
import { BoardError } from '@harness/contracts/board'
import type { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { ThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Effect } from 'effect'

import { jsonDigest } from './json-digest.ts'

type Origin =
  | { readonly kind: 'User'; readonly source: null }
  | { readonly kind: 'Invitation'; readonly source: ThreadId }

export type BoardExecution = Origin & {
  readonly threadId: ThreadId
  readonly runId: RunId
  readonly inputId: InputId
  readonly operation: string
  readonly sequence: number
  readonly outstanding: boolean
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
        event.runId === taken.runId &&
        event.reason === 'Lost',
    )
  )
}

const settledWorkerInput = (events: ReadonlyArray<ThreadEvent>, inputId: InputId) => {
  const receipt = inputReceipt(events, inputId)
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

const pendingBoardWork = Effect.fnUntraced(
  function* (
    store: ThreadStore['Service'],
    events: ReadonlyArray<ThreadEvent>,
    runId: RunId,
    stopped: ReturnType<typeof projectStoppedTasks>,
  ) {
    if (
      Array.from(openCommandSessions(events).values()).includes(runId) ||
      projectOpenTasks(events, runId).length > 0
    ) {
      return true
    }

    for (const [worker, calls] of Map.groupBy(stopped, (call) => call.worker)) {
      const history = yield* store.read(worker)
      const stale = projectStaleWork(history, [])

      if (
        stale.run !== undefined ||
        stale.inputs.length > 0 ||
        openCommandSessions(history).size > 0 ||
        calls.some(
          ({ inputId }) =>
            !uniqueWorkerInput(events, worker, inputId) || !settledWorkerInput(history, inputId),
        )
      ) {
        return true
      }
    }

    return false
  },
  Effect.orElseSucceed(() => true),
)

const admittedInput = (events: ReadonlyArray<ThreadEvent>, runId: RunId) => {
  const inputs = runInputs(events, runId)
  const [input] = inputs

  if (
    inputs.length !== 1 ||
    input?._tag !== 'InputQueued' ||
    input.continuation ||
    input.background ||
    indirectPrefixes.some((prefix) => input.inputId.startsWith(prefix)) ||
    !acceptedOnce(events, input.inputId) ||
    !exclusiveAgentRun(events, input.inputId, runId)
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

    if (
      !latest ||
      !authority.running.has(threadId) ||
      projectThreadRun(events).runId !== runId ||
      projectPendingQuestion(events, runId)
    ) {
      return yield* new BoardError({ reason: 'Denied' })
    }

    const input = admittedInput(events, runId)
    const origin = input && executionOrigin(threadId, input, coordinationScope(events, runId))

    if (!input || !origin) {
      return yield* new BoardError({ reason: 'Denied' })
    }

    const stopped = projectStoppedTasks(events, runId)
    const workerRunning = () => stopped.some(({ worker }) => authority.running.has(worker))
    const pending = workerRunning() || (yield* pendingBoardWork(store, events, runId, stopped))

    return {
      ...origin,
      threadId,
      runId,
      inputId: input.inputId,
      operation: jsonDigest([
        threadId,
        runId,
        toolCallId,
        ...(nested ? [nested.cellId, nested.line] : []),
      ]),
      sequence: latest.sequence,
      get outstanding() {
        return pending || workerRunning()
      },
    }
  })
