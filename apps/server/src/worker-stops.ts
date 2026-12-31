import type { CancelledRun, RunTarget } from '@harness/agent-loop/run-cancellation'
import {
  projectStaleWork,
  projectStoppedTasks,
  taskInputs,
} from '@harness/agent-loop/task-delegation'
import { projectOpenTasks, projectThreadRun } from '@harness/agent-loop/thread-status'
import { isReaderAdmissionFailure } from '@harness/agent-loop/thread-store'
import type { ThreadStoreError } from '@harness/agent-loop/thread-store'
import type { InputId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Option, Semaphore } from 'effect'

import type { TaskWorktrees } from './task-worktrees.ts'

export type Cancellation = Effect.Effect<Option.Option<CancelledRun>, WorkspaceError>

export type WorkerCancellation = {
  readonly checkouts: Pick<TaskWorktrees, 'settle'>
  readonly cancel: (id: ThreadId, target: RunTarget) => Cancellation
  readonly withdrawInput: (id: ThreadId, inputId: InputId) => Effect.Effect<void, WorkspaceError>
}

type WorkerStop = {
  readonly coordinator: ThreadId
  readonly reason: 'Closed' | 'Recovery'
  readonly task?: InputId | undefined
  readonly failures?: number
  readonly settled?: boolean
}

const stopAttempts = 10
const concurrentStops = 32

export const isFailedRun = (events: ReadonlyArray<ThreadEvent>) =>
  projectThreadRun(events).failure !== undefined

export const deliverableCalls = (events: ReadonlyArray<ThreadEvent>) =>
  (isFailedRun(events) ? [] : projectOpenTasks(events)).flatMap((task) =>
    task.pending ? [{ task, call: task.pending }] : [],
  )

export const stoppedTasks = (
  events: ReadonlyArray<ThreadEvent>,
  runId = projectThreadRun(events).lastRunId,
) =>
  new Map(
    runId === undefined
      ? []
      : projectStoppedTasks(events, runId).map(({ worker, inputId }) => [worker, inputId] as const),
  )

export const makeWorkerStops = (
  execution: WorkerCancellation,
  read: (id: ThreadId) => Effect.Effect<ReadonlyArray<ThreadEvent>, ThreadStoreError>,
) => {
  const records = new Map<ThreadId, WorkerStop>()
  const stopping = Semaphore.makeUnsafe(concurrentStops)

  const pending = (worker: ThreadId) => {
    const stop = records.get(worker)

    return stop?.settled ? undefined : stop
  }

  const unsettled = () => Array.from(records).filter(([, stop]) => !stop.settled)

  const stopStaleWork = (
    worker: ThreadId,
    events: ReadonlyArray<ThreadEvent>,
    live: ReadonlyArray<InputId>,
    reason: WorkerStop['reason'] | 'Delivery',
  ) =>
    Effect.gen(function* () {
      let history = events
      let stale = projectStaleWork(history, live)

      if (stale.inputs.length > 0) {
        yield* Effect.forEach(stale.inputs, (inputId) => execution.withdrawInput(worker, inputId), {
          discard: true,
        })

        history = yield* read(worker)

        stale = projectStaleWork(history, live)
      }

      if (stale.run === undefined || (reason === 'Recovery' && isFailedRun(history))) {
        return history
      }

      const stopped = yield* execution.cancel(worker, stale.run)

      return Option.isSome(stopped) ? stopped.value.events : yield* read(worker)
    })

  const stopWorker = (worker: ThreadId, stop: WorkerStop, history?: ReadonlyArray<ThreadEvent>) => {
    let attempt = stop

    const stopRun = Effect.gen(function* () {
      const coordinator = history ?? (yield* read(stop.coordinator))
      const latest = history === undefined ? stoppedTasks(coordinator).get(worker) : undefined

      if (latest !== undefined && latest !== stop.task) {
        attempt =
          stop.task === undefined
            ? { ...stop, task: latest }
            : { coordinator: stop.coordinator, reason: 'Closed', task: latest }
      }

      const events = yield* read(worker)

      const live = projectOpenTasks(coordinator).flatMap((open) =>
        open.task.worker === worker ? taskInputs(open) : [],
      )

      yield* stopStaleWork(worker, events, live, attempt.reason)

      return live
    })

    return Effect.gen(function* () {
      const live = yield* stopping.withPermit(stopRun)

      if (live.length === 0) {
        yield* execution.checkouts.settle(stop.coordinator, worker)
      }

      if (attempt.reason === 'Closed') {
        records.set(worker, { ...attempt, settled: true })
      } else {
        records.delete(worker)
      }
    }).pipe(
      Effect.catchIf(
        (error) =>
          (error._tag === 'WorkspaceError' && error.reason === 'Busy') ||
          isReaderAdmissionFailure(error),
        () => Effect.sync(() => records.set(worker, attempt)),
      ),
      Effect.catch((error) => {
        const failures = (attempt.failures ?? 0) + 1

        return Effect.logWarning('Could not cancel a worker run.', {
          worker,
          error,
          failures,
        }).pipe(
          Effect.andThen(
            Effect.sync(() =>
              records.set(worker, { ...attempt, failures, settled: failures >= stopAttempts }),
            ),
          ),
        )
      }),
    )
  }

  const stopClosedTask = (
    worker: ThreadId,
    stop: WorkerStop & { readonly task: InputId },
    history: ReadonlyArray<ThreadEvent>,
  ) => (records.get(worker)?.task === stop.task ? Effect.void : stopWorker(worker, stop, history))

  const due = (tick: boolean) =>
    unsettled().filter(([, stop]) => tick || stop.failures === undefined)

  return {
    stopStaleWork,
    stopWorker,
    stopClosedTask,
    due,
    pending,
    size: () => unsettled().length,
  }
}
