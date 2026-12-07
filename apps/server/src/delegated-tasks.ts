import {
  awaitsTaskContinuation,
  projectStoppedTasks,
  projectWorkerReply,
  workerInput,
} from '@harness/agent-loop/task-delegation'
import type { WorkerInput } from '@harness/agent-loop/task-delegation'
import { submittedInput } from '@harness/agent-loop/thread-projections'
import {
  projectOpenTasks,
  projectPendingCalls,
  projectPendingQuestion,
  projectThreadRun,
} from '@harness/agent-loop/thread-status'
import type { WorkerCall } from '@harness/agent-loop/thread-status'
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
  readonly cancelInput: (id: ThreadId, inputId: InputId) => Effect.Effect<void, WorkspaceError>
  readonly isRunning: (id: ThreadId) => boolean
}

type Watch = {
  readonly revision: string
  readonly workers: ReadonlyArray<ThreadId>
  readonly delivered: boolean
  readonly resumable: boolean
  readonly resumed: boolean
}

const watchInterval = '1 second'

const isUnowned = (events: ReadonlyArray<ThreadEvent>, input: WorkerInput) =>
  Option.isNone(projectWorkerReply(events, input)) && projectPendingQuestion(events) === undefined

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
    const stopping = new Map<string, WorkerInput>()
    const closed = new Map<string, { readonly id: ThreadId; readonly runId: RunId }>()

    const read = (id: ThreadId) =>
      Effect.flatMap(ThreadStore, ({ read: events }) => events(id)).pipe(Effect.provide(store))

    const deliver = (coordinator: ThreadId, call: WorkerCall) =>
      Effect.gen(function* () {
        const input = workerInput(call)
        const { worker, inputId, text } = input

        if (call._tag === 'TaskDelegated') {
          yield* Effect.flatMap(ThreadCatalog, ({ createWorker }) =>
            createWorker(worker, coordinator),
          ).pipe(Effect.provide(catalog))
        }

        const events = yield* read(worker)

        if (submittedInput(events, inputId) === undefined) {
          yield* execution.submit({ id: worker, inputId, text, attachmentIds: [] }, call.account)
        } else if (isUnowned(events, input) && !execution.isRunning(worker)) {
          yield* execution.resume(worker)
        }

        return true
      }).pipe(
        Effect.catch((error) =>
          Effect.as(
            Effect.logWarning('Could not deliver a worker call.', { worker: call.worker, error }),
            false,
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
        const calls = projectPendingCalls(events)
        const workers = calls.map(({ worker }) => worker)
        const revision = yield* revisionOf(sequence, workers)

        const deliveries = yield* Effect.forEach(calls, (call) => deliver(id, call), {
          concurrency: 'unbounded',
        })

        const replies = yield* Effect.forEach(calls, (call) =>
          Effect.map(read(call.worker), (saved) => projectWorkerReply(saved, workerInput(call))),
        )

        const resumable =
          projectPendingQuestion(events) === undefined &&
          (calls.length === 0 ? awaitsTaskContinuation(events) : replies.some(Option.isSome))

        return {
          revision,
          workers,
          delivered: deliveries.every(Boolean),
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

        for (const input of projectStoppedTasks(events, run)) {
          stopping.set(JSON.stringify([input.worker, input.inputId]), input)
        }
      })

    const stopInput = (key: string, { worker, inputId }: WorkerInput) =>
      execution.cancelInput(worker, inputId).pipe(
        Effect.catchIf(
          ({ reason }) => reason === 'NotFound',
          () => Effect.void,
        ),
        Effect.andThen(Effect.sync(() => stopping.delete(key))),
        Effect.catchIf(
          ({ reason }) => reason === 'Busy',
          () => Effect.void,
        ),
        Effect.catch((error) =>
          Effect.logWarning('Could not cancel a worker run.', { worker, error }).pipe(
            Effect.andThen(Effect.sync(() => stopping.delete(key))),
          ),
        ),
      )

    const stopWorkers = Effect.suspend(() =>
      Effect.forEach(
        Map.groupBy(stopping, ([, { worker }]) => worker).values(),
        Effect.forEach(([key, input]) => stopInput(key, input), { discard: true }),
        { concurrency: 'unbounded', discard: true },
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

        yield* Effect.forEach(
          open,
          ({ threadId, sequence }) => watchCoordinator(threadId, sequence),
          {
            discard: true,
          },
        )

        yield* stopWorkers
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

    const stopWorkerWithoutTask = (worker: ThreadId, coordinator: ThreadId) =>
      Effect.gen(function* () {
        const { runId, failure } = projectThreadRun(yield* read(worker))

        if (runId === undefined || failure !== undefined) {
          return
        }

        const tasks = projectOpenTasks(yield* read(coordinator))

        if (tasks.every(({ task }) => task.worker !== worker)) {
          yield* execution.cancel(worker, runId)
        }
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning('Could not stop a worker without an open task.', { worker, error }),
        ),
      )

    const stopWorkersWithoutTask = turn.withPermit(
      readOpenWorkers(database).pipe(
        Effect.flatMap(
          Effect.forEach(({ worker, coordinator }) => stopWorkerWithoutTask(worker, coordinator), {
            discard: true,
          }),
        ),
        Effect.catch((error) =>
          Effect.logWarning('Could not stop the workers without an open task.', { error }),
        ),
      ),
    )

    const watch = stopWorkersWithoutTask.pipe(
      Effect.andThen(
        reconcile.pipe(Effect.andThen(Queue.take(wakes)), Effect.forever, Effect.raceFirst(tick)),
      ),
    )

    const cancel = (id: ThreadId, runId: RunId) =>
      Effect.gen(function* () {
        yield* execution.cancel(id, runId)

        yield* turn.withPermit(
          stopCancelledTasks(id, runId).pipe(
            Effect.andThen(stopWorkers),
            Effect.catch((error) =>
              Effect.logWarning('Could not cancel delegated tasks.', { id, error }),
            ),
          ),
        )

        yield* wake
      })

    const taskFinished = (id: ThreadId, runId: RunId) => {
      closed.set(JSON.stringify([id, runId]), { id, runId })
    }

    return { cancel, taskFinished, wake, watch }
  })
