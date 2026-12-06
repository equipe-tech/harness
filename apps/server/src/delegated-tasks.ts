import {
  awaitsTaskContinuation,
  projectCancelledTasks,
  projectTaskResult,
  taskInputId,
} from '@harness/agent-loop/task-delegation'
import { submittedInput } from '@harness/agent-loop/thread-projections'
import {
  projectPendingQuestion,
  projectPendingTasks,
  projectThreadRun,
} from '@harness/agent-loop/thread-status'
import type { PendingTask } from '@harness/agent-loop/thread-status'
import { readOpenTaskRuns, readTaskProgress, ThreadStore } from '@harness/agent-loop/thread-store'
import type { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { SubmitThreadInput, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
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
  readonly resumable: boolean
  readonly resumed: boolean
}

const watchInterval = '1 second'

const isUnowned = (events: ReadonlyArray<ThreadEvent>, inputId: InputId) =>
  Option.isNone(projectTaskResult(events, inputId)) && projectPendingQuestion(events) === undefined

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
    const stopping = new Map<ThreadId, InputId>()

    const read = (id: ThreadId) =>
      Effect.flatMap(ThreadStore, ({ read: events }) => events(id)).pipe(Effect.provide(store))

    const startWorker = (
      coordinator: ThreadId,
      { worker, toolCallId, task, account }: PendingTask,
    ) =>
      Effect.gen(function* () {
        const inputId = taskInputId(toolCallId)

        yield* Effect.flatMap(ThreadCatalog, ({ createWorker }) =>
          createWorker(worker, coordinator),
        ).pipe(Effect.provide(catalog))

        const events = yield* read(worker)

        if (submittedInput(events, inputId) === undefined) {
          yield* execution.submit({ id: worker, inputId, text: task, attachmentIds: [] }, account)

          return
        }

        if (isUnowned(events, inputId) && !execution.isRunning(worker)) {
          yield* execution.resume(worker)
        }
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning('Could not start a delegated task.', { worker, error }),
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
        const tasks = projectPendingTasks(events)
        const workers = tasks.map(({ worker }) => worker)
        const revision = yield* revisionOf(sequence, workers)

        yield* Effect.forEach(tasks, (task) => startWorker(id, task), {
          concurrency: 'unbounded',
          discard: true,
        })

        const results = yield* Effect.forEach(tasks, ({ worker, toolCallId }) =>
          Effect.map(read(worker), (saved) => projectTaskResult(saved, taskInputId(toolCallId))),
        )

        const resumable =
          projectPendingQuestion(events) === undefined &&
          (tasks.length === 0 ? awaitsTaskContinuation(events) : results.some(Option.isSome))

        return { revision, workers, resumable, resumed: false } satisfies Watch
      })

    const stopCancelledTasks = (id: ThreadId, runId?: RunId) =>
      Effect.gen(function* () {
        const events = yield* read(id)
        const run = runId ?? projectThreadRun(events).lastRunId

        if (run === undefined) {
          return
        }

        for (const { worker, toolCallId } of projectCancelledTasks(events, run)) {
          stopping.set(worker, taskInputId(toolCallId))
        }
      })

    const stopWorkers = Effect.forEach(
      stopping,
      ([worker, inputId]) =>
        execution.cancelInput(worker, inputId).pipe(
          Effect.catchIf(
            ({ reason }) => reason === 'NotFound',
            () => Effect.void,
          ),
          Effect.andThen(Effect.sync(() => stopping.delete(worker))),
          Effect.catchIf(
            ({ reason }) => reason === 'Busy',
            () => Effect.void,
          ),
          Effect.catch((error) =>
            Effect.logWarning('Could not cancel a worker run.', { worker, error }).pipe(
              Effect.andThen(Effect.sync(() => stopping.delete(worker))),
            ),
          ),
        ),
      { concurrency: 'unbounded', discard: true },
    )

    const watchCoordinator = (id: ThreadId, sequence: number) =>
      Effect.gen(function* () {
        if (execution.isRunning(id)) {
          return
        }

        const prior = watched.get(id)

        const current =
          prior !== undefined && prior.revision === (yield* revisionOf(sequence, prior.workers))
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

    const watch = reconcile.pipe(
      Effect.andThen(Queue.take(wakes)),
      Effect.forever,
      Effect.raceFirst(tick),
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

    return { cancel, wake, watch }
  })
