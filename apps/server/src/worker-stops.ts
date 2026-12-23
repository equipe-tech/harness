import type { CancelledRun } from '@harness/agent-loop/run-cancellation'
import {
  projectStaleWork,
  projectStoppedTasks,
  taskInputs,
} from '@harness/agent-loop/task-delegation'
import { projectOpenTasks, projectThreadRun } from '@harness/agent-loop/thread-status'
import { isReaderAdmissionFailure } from '@harness/agent-loop/thread-store'
import type { ThreadStoreError } from '@harness/agent-loop/thread-store'
import type { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Option } from 'effect'

export type Cancellation = Effect.Effect<Option.Option<CancelledRun>, WorkspaceError>

export type WorkerCancellation = {
  readonly cancel: (id: ThreadId, runId: RunId) => Cancellation
  readonly withdrawInput: (id: ThreadId, inputId: InputId) => Effect.Effect<void, WorkspaceError>
}

type WorkerStop = {
  readonly coordinator: ThreadId
  readonly reason: 'Closed' | 'Recovery'
  readonly task?: InputId | undefined
  readonly failures?: number
}

const stopAttempts = 10

export const isFailedRun = (events: ReadonlyArray<ThreadEvent>) =>
  projectThreadRun(events).failure !== undefined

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
  const stopping = new Map<ThreadId, WorkerStop>()
  const abandoned = new Map<ThreadId, InputId>()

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

    return Effect.gen(function* () {
      const events = yield* read(worker)
      const coordinator = history ?? (yield* read(stop.coordinator))

      attempt = { ...stop, task: stop.task ?? stoppedTasks(coordinator).get(worker) }

      const live = projectOpenTasks(coordinator).flatMap((task) =>
        task.task.worker === worker ? taskInputs(task) : [],
      )

      yield* stopStaleWork(worker, events, live, stop.reason)

      stopping.delete(worker)

      abandoned.delete(worker)
    }).pipe(
      Effect.catchIf(
        (error) =>
          (error._tag === 'WorkspaceError' && error.reason === 'Busy') ||
          isReaderAdmissionFailure(error),
        () => Effect.sync(() => stopping.set(worker, attempt)),
      ),
      Effect.catch((error) => {
        const failures = (stop.failures ?? 0) + 1

        return Effect.logWarning('Could not cancel a worker run.', {
          worker,
          error,
          failures,
        }).pipe(
          Effect.andThen(
            Effect.sync(() => {
              if (failures < stopAttempts) {
                stopping.set(worker, { ...attempt, failures })

                return
              }

              stopping.delete(worker)

              if (attempt.task !== undefined) {
                abandoned.set(worker, attempt.task)
              }
            }),
          ),
        )
      }),
    )
  }

  const stopClosedTask = (
    worker: ThreadId,
    stop: WorkerStop & { readonly task: InputId },
    history: ReadonlyArray<ThreadEvent>,
  ) =>
    stopping.get(worker)?.task === stop.task || abandoned.get(worker) === stop.task
      ? Effect.void
      : stopWorker(worker, stop, history)

  const due = (tick: boolean) =>
    Array.from(stopping).filter(([, stop]) => tick || stop.failures === undefined)

  return {
    stopStaleWork,
    stopWorker,
    stopClosedTask,
    due,
    pending: (worker: ThreadId) => stopping.get(worker),
    size: () => stopping.size,
  }
}
