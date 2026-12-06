import { projectTaskResult, taskInputId } from '@harness/agent-loop/task-delegation'
import { activeRun, submittedInput } from '@harness/agent-loop/thread-projections'
import { projectPendingQuestion, projectPendingTasks } from '@harness/agent-loop/thread-status'
import type { PendingTask } from '@harness/agent-loop/thread-status'
import { readThreadsWithPendingTasks, ThreadStore } from '@harness/agent-loop/thread-store'
import type { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { SubmitThreadInput, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Effect, Option } from 'effect'
import type { Layer } from 'effect'

type TaskExecution = {
  readonly submit: (request: SubmitThreadInput) => Effect.Effect<InputId, WorkspaceError>
  readonly resume: (id: ThreadId) => Effect.Effect<void>
  readonly cancel: (id: ThreadId, runId: RunId) => Effect.Effect<void, WorkspaceError>
  readonly isRunning: (id: ThreadId) => boolean
}

const isUnowned = (events: ReadonlyArray<ThreadEvent>, inputId: InputId) =>
  Option.isNone(projectTaskResult(events, inputId)) && projectPendingQuestion(events) === undefined

export const makeDelegatedTasks = <E>(
  database: string,
  catalog: Layer.Layer<ThreadCatalog, E>,
  execution: TaskExecution,
) => {
  const store = ThreadStore.sqlite(database)

  const read = (id: ThreadId) =>
    Effect.flatMap(ThreadStore, ({ read: events }) => events(id)).pipe(Effect.provide(store))

  const startWorker = (coordinator: ThreadId, { worker, toolCallId, task }: PendingTask) =>
    Effect.gen(function* () {
      const inputId = taskInputId(toolCallId)

      yield* Effect.flatMap(ThreadCatalog, ({ createWorker }) =>
        createWorker(worker, coordinator),
      ).pipe(Effect.provide(catalog))

      const events = yield* read(worker)

      if (submittedInput(events, inputId) === undefined) {
        yield* execution.submit({ id: worker, inputId, text: task, attachmentIds: [] })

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

  const advance = (id: ThreadId, coordinator: ThreadId | null) =>
    Effect.gen(function* () {
      const events = yield* read(id).pipe(Effect.orElseSucceed(() => []))

      yield* Effect.forEach(projectPendingTasks(events), (task) => startWorker(id, task), {
        concurrency: 'unbounded',
        discard: true,
      })

      if (coordinator === null || projectPendingQuestion(events) !== undefined) {
        return
      }

      const waiting = yield* read(coordinator).pipe(Effect.orElseSucceed(() => []))

      if (projectPendingTasks(waiting).some(({ worker }) => worker === id)) {
        yield* execution.resume(coordinator)
      }
    })

  const cancelWorker = ({ worker }: PendingTask) =>
    Effect.gen(function* () {
      const run = activeRun(yield* read(worker))

      if (Option.isSome(run)) {
        yield* execution.cancel(worker, run.value)
      }
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning('Could not cancel a worker run.', { worker, error }),
      ),
    )

  const recover = readThreadsWithPendingTasks(database).pipe(
    Effect.flatMap(
      Effect.forEach((id) => Effect.andThen(advance(id, null), execution.resume(id)), {
        discard: true,
      }),
    ),
    Effect.catch((error) => Effect.logWarning('Could not continue delegated tasks.', { error })),
  )

  const pendingBeforeCancel = (id: ThreadId, runId: RunId) =>
    Effect.gen(function* () {
      const known = yield* Effect.flatMap(ThreadCatalog, ({ exists }) => exists(id)).pipe(
        Effect.provide(catalog),
      )

      return known ? projectPendingTasks(yield* read(id), runId) : []
    }).pipe(Effect.orElseSucceed((): ReadonlyArray<PendingTask> => []))

  const cancel = (id: ThreadId, runId: RunId) =>
    Effect.gen(function* () {
      const pending = yield* pendingBeforeCancel(id, runId)

      yield* execution.cancel(id, runId)

      if (pending.length === 0) {
        return
      }

      const events = yield* read(id).pipe(Effect.orElseSucceed(() => []))

      if (events.some((event) => event._tag === 'RunCancelled' && event.runId === runId)) {
        yield* Effect.forEach(pending, cancelWorker, { concurrency: 'unbounded', discard: true })
      }
    })

  return { advance, cancel, recover }
}
