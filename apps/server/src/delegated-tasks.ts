import {
  awaitsTaskContinuation,
  projectStaleWork,
  projectStoppedTasks,
  projectWorkerReply,
  taskInputs,
  workerInput,
} from '@harness/agent-loop/task-delegation'
import type { WorkerInput } from '@harness/agent-loop/task-delegation'
import { submittedInput } from '@harness/agent-loop/thread-projections'
import {
  projectOpenTasks,
  projectPendingQuestion,
  projectThreadRun,
} from '@harness/agent-loop/thread-status'
import type { OpenTask, WorkerCall } from '@harness/agent-loop/thread-status'
import { readOpenTaskRuns, readTaskProgress, ThreadStore } from '@harness/agent-loop/thread-store'
import type { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { SubmitThreadInput, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { readOpenWorkers, ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Effect, Option, Queue, Semaphore } from 'effect'
import type { Layer } from 'effect'

type TaskExecution = {
  readonly submit: (
    request: SubmitThreadInput,
    account?: string,
  ) => Effect.Effect<InputId, WorkspaceError>
  readonly resume: (id: ThreadId) => Effect.Effect<void>
  readonly cancel: (id: ThreadId, runId: RunId) => Effect.Effect<void, WorkspaceError>
  readonly withdrawInput: (id: ThreadId, inputId: InputId) => Effect.Effect<void, WorkspaceError>
  readonly isRunning: (id: ThreadId) => boolean
}

type Watch = {
  readonly revision: string
  readonly workers: ReadonlyArray<ThreadId>
  readonly delivered: boolean
  readonly running: ReadonlyArray<ThreadId>
  readonly resumable: boolean
  readonly resumed: boolean
}

const watchInterval = '1 second'

const isFailedRun = (events: ReadonlyArray<ThreadEvent>) =>
  projectThreadRun(events).failure !== undefined

const isUnowned = (events: ReadonlyArray<ThreadEvent>, input: WorkerInput) =>
  Option.isNone(projectWorkerReply(events, input)) && projectPendingQuestion(events) === undefined

const stopStaleWork = (
  execution: TaskExecution,
  worker: ThreadId,
  events: ReadonlyArray<ThreadEvent>,
  live: ReadonlyArray<InputId>,
  stopsFailedRun: boolean,
) =>
  Effect.gen(function* () {
    const { run, inputs } = projectStaleWork(events, live)
    const stops = run !== undefined && (stopsFailedRun || !isFailedRun(events))

    if (stops) {
      yield* execution.cancel(worker, run)
    }

    yield* Effect.forEach(inputs, (inputId) => execution.withdrawInput(worker, inputId), {
      discard: true,
    })

    return stops || inputs.length > 0
  })

export const makeDelegatedTasks = <E>(
  database: string,
  catalog: Layer.Layer<ThreadCatalog, E>,
  execution: TaskExecution,
) =>
  Effect.gen(function* () {
    const store = ThreadStore.sqlite(database)
    const turn = yield* Semaphore.make(1)
    const wakes = yield* Queue.sliding<void>(1)
    const watched = new Map<ThreadId, Watch>()
    const stopping = new Map<ThreadId, ThreadId>()
    const closed = new Map<string, { readonly id: ThreadId; readonly runId: RunId }>()

    const read = (id: ThreadId) =>
      Effect.flatMap(ThreadStore, ({ read: events }) => events(id)).pipe(Effect.provide(store))

    const deliver = (coordinator: ThreadId, task: OpenTask, call: WorkerCall) =>
      Effect.gen(function* () {
        const input = workerInput(call)
        const { worker, inputId, text } = input

        if (call._tag === 'TaskDelegated') {
          yield* Effect.flatMap(ThreadCatalog, ({ prepareWorker }) =>
            prepareWorker(worker, coordinator, call.settings),
          ).pipe(Effect.provide(catalog))
        }

        const saved = yield* read(worker)

        const events = (yield* stopStaleWork(execution, worker, saved, taskInputs(task), true))
          ? yield* read(worker)
          : saved

        if (submittedInput(events, inputId) === undefined) {
          yield* execution.submit({ id: worker, inputId, text, attachmentIds: [] }, call.account)

          return 'Pending'
        }

        if (!isUnowned(events, input)) {
          return 'Saved'
        }

        if (execution.isRunning(worker)) {
          return 'Running'
        }

        yield* execution.resume(worker)

        return 'Pending'
      }).pipe(
        Effect.catch((error) =>
          Effect.as(
            Effect.logWarning('Could not deliver a worker call.', { worker: call.worker, error }),
            'Pending' as const,
          ),
        ),
      )

    const revisionOf = (sequence: number, workers: ReadonlyArray<ThreadId>) =>
      readTaskProgress(database, workers).pipe(
        Effect.map((progress) =>
          [
            sequence,
            ...workers.map(
              (worker) => progress.find(({ threadId }) => threadId === worker)?.sequence ?? 0,
            ),
          ].join(':'),
        ),
      )

    const inspect = (id: ThreadId, sequence: number) =>
      Effect.gen(function* () {
        const events = yield* read(id)

        const pending = projectOpenTasks(events).flatMap((task) =>
          task.pending ? [{ task, call: task.pending }] : [],
        )

        const calls = pending.map(({ call }) => call)
        const workers = calls.map(({ worker }) => worker)
        const revision = yield* revisionOf(sequence, workers)

        const deliveries = yield* Effect.forEach(
          pending,
          ({ task, call }) => deliver(id, task, call),
          { concurrency: 'unbounded' },
        )

        const replies = yield* Effect.forEach(calls, (call) =>
          Effect.map(read(call.worker), (saved) => projectWorkerReply(saved, workerInput(call))),
        )

        const resumable =
          projectPendingQuestion(events) === undefined &&
          (calls.length === 0 ? awaitsTaskContinuation(events) : replies.some(Option.isSome))

        return {
          revision,
          workers,
          delivered: deliveries.every((delivery) => delivery !== 'Pending'),
          running: workers.filter((_, index) => deliveries[index] === 'Running'),
          resumable,
          resumed: false,
        } satisfies Watch
      })

    const stopCancelledTasks = (id: ThreadId, runId?: RunId) =>
      Effect.gen(function* () {
        const events = yield* read(id)
        const run = runId ?? projectThreadRun(events).lastRunId

        if (run === undefined) {
          return
        }

        for (const { worker } of projectStoppedTasks(events, run)) {
          stopping.set(worker, id)
        }
      })

    const stopWorkWithoutTask = (
      worker: ThreadId,
      coordinator: ThreadId,
      stopsFailedRun: boolean,
    ) =>
      Effect.gen(function* () {
        const events = yield* read(worker)

        const live = projectOpenTasks(yield* read(coordinator)).flatMap((task) =>
          task.task.worker === worker ? taskInputs(task) : [],
        )

        yield* stopStaleWork(execution, worker, events, live, stopsFailedRun)
      })

    const stopWorker = (worker: ThreadId, coordinator: ThreadId) =>
      stopWorkWithoutTask(worker, coordinator, true).pipe(
        Effect.andThen(Effect.sync(() => stopping.delete(worker))),
        Effect.catchIf(
          (error) => error._tag === 'WorkspaceError' && error.reason === 'Busy',
          () => Effect.void,
        ),
        Effect.catch((error) =>
          Effect.logWarning('Could not cancel a worker run.', { worker, error }).pipe(
            Effect.andThen(Effect.sync(() => stopping.delete(worker))),
          ),
        ),
      )

    const stopWorkers = Effect.suspend(() =>
      Effect.forEach(
        Array.from(stopping),
        ([worker, coordinator]) => stopWorker(worker, coordinator),
        {
          concurrency: 'unbounded',
          discard: true,
        },
      ),
    )

    const stopClosedTasks = Effect.suspend(() =>
      Effect.forEach(
        Array.from(closed),
        ([key, { id, runId }]) =>
          stopCancelledTasks(id, runId).pipe(Effect.andThen(Effect.sync(() => closed.delete(key)))),
        { discard: true },
      ),
    )

    const watchCoordinator = (id: ThreadId, sequence: number) =>
      Effect.gen(function* () {
        if (execution.isRunning(id)) {
          return
        }

        const prior = watched.get(id)

        const current =
          prior !== undefined &&
          prior.delivered &&
          prior.running.every(execution.isRunning) &&
          prior.revision === (yield* revisionOf(sequence, prior.workers))
            ? prior
            : yield* inspect(id, sequence)

        watched.set(id, current)

        if (current.resumable && !current.resumed) {
          watched.set(id, { ...current, resumed: true })

          yield* execution.resume(id)
        }
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning('Could not continue delegated tasks.', { id, error }),
        ),
      )

    let retry = false

    const reconcile = turn.withPermit(
      Effect.gen(function* () {
        if (retry) {
          retry = false

          for (const [id, current] of watched) {
            watched.set(id, { ...current, resumed: false })
          }
        }

        const open = yield* readOpenTaskRuns(database)
        const ids = new Set(open.map(({ threadId }) => threadId))

        for (const id of watched.keys()) {
          if (!ids.has(id)) {
            watched.delete(id)

            yield* stopCancelledTasks(id)
          }
        }

        yield* stopClosedTasks

        yield* stopWorkers

        yield* Effect.forEach(
          open,
          ({ threadId, sequence }) => watchCoordinator(threadId, sequence),
          {
            discard: true,
          },
        )
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning('Could not continue delegated tasks.', { error }),
        ),
      ),
    )

    const wake = Effect.sync(() => {
      Queue.offerUnsafe(wakes, undefined)
    })

    const tick = Effect.sleep(watchInterval).pipe(
      Effect.andThen(
        Effect.sync(() => {
          retry = true

          Queue.offerUnsafe(wakes, undefined)
        }),
      ),
      Effect.forever,
    )

    const stopAllWorkWithoutTask = turn.withPermit(
      readOpenWorkers(database).pipe(
        Effect.flatMap(
          Effect.forEach(
            ({ worker, coordinator }) =>
              stopWorkWithoutTask(worker, coordinator, false).pipe(
                Effect.catch((error) =>
                  Effect.logWarning('Could not stop worker work without an open task.', {
                    worker,
                    error,
                  }),
                ),
              ),
            { discard: true },
          ),
        ),
        Effect.catch((error) =>
          Effect.logWarning('Could not stop worker work without an open task.', { error }),
        ),
      ),
    )

    const watch = stopAllWorkWithoutTask.pipe(
      Effect.andThen(
        reconcile.pipe(Effect.andThen(Queue.take(wakes)), Effect.forever, Effect.raceFirst(tick)),
      ),
    )

    const cancel = (id: ThreadId, runId: RunId) =>
      turn
        .withPermit(
          execution.cancel(id, runId).pipe(
            Effect.andThen(
              stopCancelledTasks(id, runId).pipe(
                Effect.andThen(stopWorkers),
                Effect.catch((error) =>
                  Effect.logWarning('Could not cancel delegated tasks.', { id, error }),
                ),
              ),
            ),
          ),
        )
        .pipe(Effect.andThen(wake))

    const taskFinished = (id: ThreadId, runId: RunId) => {
      closed.set(JSON.stringify([id, runId]), { id, runId })
    }

    return { cancel, taskFinished, wake, watch }
  })
