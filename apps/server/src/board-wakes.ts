import {
  coordinationBindings,
  coordinationAccessSql,
} from '@harness/agent-loop/coordination-append'
import { privateUserInput } from '@harness/agent-loop/run-authority'
import { pendingBoardWait, unreadBoardWake } from '@harness/agent-loop/thread-coordination'
import { pendingInput } from '@harness/agent-loop/thread-projections'
import { projectThreadRun } from '@harness/agent-loop/thread-status'
import type { ThreadStore } from '@harness/agent-loop/thread-store'
import type { InputId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Effect, Schedule } from 'effect'
import { Latch } from 'effect'
import type { SqlClient } from 'effect/sql'

import { pendingBoardSignals } from './board-signals.ts'
import type { ThreadExecution } from './thread-execution.ts'

type Candidate = {
  readonly threadId: ThreadId
  readonly runId: RunId
  readonly toolCallId: ToolCallId
  readonly operation: string
  readonly state?: 'Consumed' | 'Cancelled'
  readonly takeover?: InputId | null
}

const followups = (reader: SqlClient.SqlClient) => reader<Candidate>`
  SELECT w.thread_id AS threadId,w.run_id AS runId,w.tool_call_id AS toolCallId,w.operation,w.state,w.takeover
  FROM board_waits w JOIN threads t ON t.id=w.thread_id
  WHERE w.settled=0 AND w.state<>'Waiting' AND t.coordinator IS NULL
`

export const boardWakeAccess = (
  reader: SqlClient.SqlClient,
  threadId: ThreadId,
  runId: RunId,
  operation?: string,
) =>
  reader
    .unsafe(
      `
   SELECT 1 FROM board_waits w JOIN board_runs b ON b.thread_id=w.thread_id AND b.run_id=w.run_id
   JOIN board_objectives o ON o.id=b.objective AND o.id=w.objective
   JOIN room_members m ON m.room=o.room AND m.thread_id=w.thread_id
   JOIN threads t ON t.id=w.thread_id
   WHERE w.thread_id=? AND w.run_id=? AND w.settled=0 AND b.revoked=0
     AND CASE WHEN ? IS NULL THEN w.state='Consumed' ELSE w.operation=? AND w.state<>'Cancelled' END
     AND o.paused=0 AND t.read_only=0 AND NOT EXISTS(SELECT 1 FROM thread_starts WHERE id=w.thread_id)
     AND EXISTS (${coordinationAccessSql})
 `,
      [
        threadId,
        runId,
        operation ?? null,
        operation ?? null,
        ...coordinationBindings({ coordination: { source: threadId } }),
      ],
    )
    .pipe(Effect.map((rows) => rows.length > 0))

const retire = Effect.fnUntraced(function* (
  execution: ThreadExecution['Service'],
  store: ThreadStore['Service'],
  candidate: Candidate,
  busy: () => void,
) {
  const { threadId, runId, toolCallId } = candidate
  const events = yield* store.read(threadId)
  const active = projectThreadRun(events)
  const queued = pendingInput(events).find(privateUserInput)

  if (
    !active.runId &&
    active.lastRunId === runId &&
    queued &&
    queued.inputId === candidate.takeover
  ) {
    return yield* execution.continueRun(threadId)
  }

  if (active.runId !== runId) {
    return
  }

  const pending =
    pendingBoardWait(events)?.toolCallId === toolCallId ||
    unreadBoardWake(events, runId, toolCallId)

  if (pending && queued) {
    return yield* execution.resumeAgent(threadId, {
      board: runId,
      toolCallId,
      phase: 'Takeover',
      busy,
    })
  }

  yield* execution.cancel(threadId, runId)
})

const retry = Schedule.min([Schedule.exponential('200 millis'), Schedule.spaced('30 seconds')])

export const startBoardWakes = Effect.fnUntraced(function* (
  reader: SqlClient.SqlClient,
  execution: ThreadExecution['Service'],
  changed: Latch.Latch,
  enabled: boolean,
  store: ThreadStore['Service'],
) {
  const { changes, agentBusy, resumeAgent } = execution
  const released = new Set<ThreadId>()

  yield* changes.onBoardChange((thread) => {
    if (thread === undefined || released.delete(thread)) {
      changed.openUnsafe()
    }
  })

  const submit = Effect.fnUntraced(function* (candidate: Candidate) {
    const { threadId, runId, toolCallId, state } = candidate

    const busy = () => {
      released.add(threadId)
    }

    if (agentBusy(threadId)) {
      return busy()
    }

    if (state === 'Cancelled') {
      return yield* retire(execution, store, candidate, busy)
    }

    if (!enabled || !(yield* boardWakeAccess(reader, threadId, runId, candidate.operation))) {
      return
    }

    yield* resumeAgent(threadId, { board: runId, toolCallId, busy, ...(state && { phase: state }) })
  })

  const failures = yield* Latch.make()

  const retryFailed = failures.await.pipe(
    Effect.andThen(failures.close),
    Effect.andThen(Effect.sleep('2 seconds')),
    Effect.andThen(changed.open),
    Effect.forever,
  )

  yield* Effect.forkScoped(retryFailed)

  const reconcile = (candidate: Candidate) =>
    submit(candidate).pipe(
      Effect.retry({
        schedule: retry,
        times: 3,
        while: (error) =>
          error._tag !== 'WorkspaceError' || ['Busy', 'Unavailable'].includes(error.reason),
      }),
      Effect.catch((error) => {
        if (error._tag !== 'WorkspaceError' || ['Busy', 'Unavailable'].includes(error.reason)) {
          failures.openUnsafe()
        }

        return Effect.logWarning('Could not resume the Board listener.', {
          threadId: candidate.threadId,
          error,
        })
      }),
    )

  const dispatch = Effect.gen(function* () {
    changed.closeUnsafe()

    const terminal = yield* followups(reader)
    const signals = enabled ? yield* pendingBoardSignals(reader) : []

    yield* Effect.forEach([...terminal, ...signals], reconcile, { concurrency: 4, discard: true })
  })

  yield* changed.open

  yield* changed.await.pipe(
    Effect.andThen(
      dispatch.pipe(
        Effect.tapError((error) =>
          Effect.logWarning('Could not recover Board listeners.', { error }),
        ),
        Effect.retry(retry),
      ),
    ),
    Effect.forever,
    Effect.forkScoped,
  )
})
