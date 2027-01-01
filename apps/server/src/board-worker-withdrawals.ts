import { inputRun } from '@harness/agent-loop/run-cancellation'
import { isolatedTask } from '@harness/agent-loop/task-checkouts'
import type { TaskCheckouts } from '@harness/agent-loop/task-checkouts'
import { workerInput } from '@harness/agent-loop/task-delegation'
import { threadDatabaseWriter } from '@harness/agent-loop/thread-database'
import { projectRunTasks, projectThreadRun } from '@harness/agent-loop/thread-status'
import type { WorkerCall } from '@harness/agent-loop/thread-status'
import { receiptEvent } from '@harness/agent-loop/thread-store'
import type { ThreadStore } from '@harness/agent-loop/thread-store'
import type { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Effect, Option } from 'effect'
import { SqlClient } from 'effect/sql'

type Closed = ReturnType<typeof projectRunTasks>['closed'][number]

type Candidate = { readonly call: WorkerCall } & (
  | { readonly check: 'Stop' | 'Setup' }
  | { readonly check: 'Answer'; readonly task: InputId }
)

type Checkout = Partial<Pick<TaskCheckouts, 'startFailure'>>

type Read = ThreadStore['Service']['read']

const outcome = (events: ReadonlyArray<ThreadEvent>, { pending, closedAt }: Closed) => {
  const result = events[closedAt + 1]

  if (
    pending &&
    result?._tag === 'ToolCallFinished' &&
    !result.nested &&
    result.runId === pending.runId &&
    result.toolCallId === pending.toolCallId
  ) {
    return result.outcome._tag
  }
}

const candidate = (events: ReadonlyArray<ThreadEvent>, closed: Closed): Candidate | undefined => {
  const { pending, task } = closed
  const result = outcome(events, closed)

  if (!pending) {
    return
  }

  if (result === 'Cancelled') {
    return { call: pending, check: 'Stop' }
  }

  if (result === 'Failed' && pending._tag === 'WorkerMessaged') {
    return { call: pending, check: 'Answer', task: workerInput(task).inputId }
  }

  if (result === 'Failed' && task.isolation) {
    return { call: pending, check: 'Setup' }
  }
}

const cancelledQuestion = (events: ReadonlyArray<ThreadEvent>, task: InputId) => {
  const runId = Option.getOrUndefined(inputRun(events, task))

  const question = events.findLast(
    (event) => event._tag === 'QuestionAsked' && event.runId === runId,
  )

  return (
    question?._tag === 'QuestionAsked' &&
    events.some(
      (event) =>
        event._tag === 'ToolCallFinished' &&
        !event.nested &&
        event.runId === runId &&
        event.toolCallId === question.toolCallId &&
        event.sequence > question.sequence &&
        event.outcome._tag === 'Cancelled',
    )
  )
}

const record = Effect.fnUntraced(function* (
  thread: ThreadId,
  runId: RunId,
  candidates: ReadonlyArray<Candidate>,
  { startFailure }: Checkout,
  read: Read,
) {
  const sql = yield* SqlClient.SqlClient

  const [installed] = yield* sql`
    SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'board_worker_withdrawals'
  `

  if (!installed) {
    return
  }

  const [bound] = yield* sql`
    SELECT 1 FROM board_runs WHERE thread_id = ${thread} AND run_id = ${runId} AND revoked = 0
  `

  if (!bound) {
    return
  }

  const inputs = []

  for (const entry of candidates) {
    const { worker, inputId } = workerInput(entry.call)

    if (entry.check === 'Answer' && !cancelledQuestion(yield* read(worker), entry.task)) {
      continue
    }

    if (
      entry.check === 'Setup' &&
      (!startFailure || (yield* startFailure(isolatedTask(thread, entry.call))) === undefined)
    ) {
      continue
    }

    inputs.push({ worker, inputId })
  }

  yield* sql`
    INSERT INTO board_worker_withdrawals(thread_id, run_id, worker, input_id)
    SELECT ${thread}, ${runId}, json_extract(call.value, '$.worker'), json_extract(call.value, '$.inputId')
    FROM json_each(${JSON.stringify(inputs)}) call
    WHERE NOT EXISTS (
      SELECT 1 FROM thread_events
      WHERE thread_id = json_extract(call.value, '$.worker') AND ${receiptEvent(sql)}
        AND json_extract(payload, '$.inputId') = json_extract(call.value, '$.inputId')
    )
    ON CONFLICT DO NOTHING
  `
})

export const makeWorkerWithdrawals = (
  database: string,
  checkouts: Checkout,
  { settingUp }: { readonly settingUp: (worker: ThreadId) => boolean },
  read: Read,
) =>
  Effect.fnUntraced(function* (thread: ThreadId, events: ReadonlyArray<ThreadEvent>) {
    const { lastRunId: runId } = projectThreadRun(events)

    if (!runId) {
      return
    }

    const candidates = projectRunTasks(events, runId).closed.flatMap((closed) => {
      const stopped = candidate(events, closed)

      return stopped && !settingUp(stopped.call.worker) ? [stopped] : []
    })

    if (candidates.length > 0) {
      yield* record(thread, runId, candidates, checkouts, read).pipe(
        Effect.provide(threadDatabaseWriter(database)),
      )
    }
  })
