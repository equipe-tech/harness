import type { CancelledRun } from '@harness/agent-loop/run-cancellation'
import {
  projectCallReply,
  projectStaleWork,
  projectStoppedTasks,
  taskContinuation,
  taskInputs,
  workerInput,
} from '@harness/agent-loop/task-delegation'
import { serverDatabase } from '@harness/agent-loop/thread-database'
import { submittedInput } from '@harness/agent-loop/thread-projections'
import {
  projectOpenTasks,
  projectPendingQuestion,
  projectThreadRun,
} from '@harness/agent-loop/thread-status'
import type { OpenTask, WorkerCall } from '@harness/agent-loop/thread-status'
import {
  isReaderAdmissionFailure,
  onTaskCommit,
  readOpenTaskRuns,
  readTaskProgress,
  ThreadStore,
} from '@harness/agent-loop/thread-store'
import type { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { SubmitThreadInput } from '@harness/contracts/workspace-rpc'
import { readOpenWorkers, ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Clock, Effect, Option, Queue, RcMap, Semaphore } from 'effect'
import type { Layer } from 'effect'

import { storedThread } from './thread-attempt.ts'
import { pace } from './thread-changes.ts'

type Cancellation = Effect.Effect<Option.Option<CancelledRun>, WorkspaceError>

type TaskExecution = {
  readonly submit: (
    request: SubmitThreadInput,
    account?: string,
  ) => Effect.Effect<InputId, WorkspaceError>
  readonly resume: (id: ThreadId) => Effect.Effect<void>
  readonly cancel: (id: ThreadId, runId: RunId) => Cancellation
  readonly cancelInput: (id: ThreadId, inputId: InputId) => Cancellation
  readonly withdrawInput: (id: ThreadId, inputId: InputId) => Effect.Effect<void, WorkspaceError>
  readonly isRunning: (id: ThreadId) => boolean
}

type WatchReason = 'Wake' | 'Tick'

type Watch = {
  readonly revision: string
  readonly workers: ReadonlyArray<ThreadId>
  readonly retryOnTick: ReadonlySet<number>
  readonly running: ReadonlyArray<ThreadId>
  readonly resumable: boolean
  readonly resumed: boolean
}

type WorkerStop = {
  readonly coordinator: ThreadId
  readonly reason: 'Closed' | 'Recovery'
}

const isFailedRun = (events: ReadonlyArray<ThreadEvent>) =>
  projectThreadRun(events).failure !== undefined

export const makeDelegatedTasks = <E>(
  database: string,
  catalog: Layer.Layer<ThreadCatalog, E>,
  execution: TaskExecution,
) =>
  Effect.gen(function* () {
    const storage = yield* serverDatabase(database)
    const store = ThreadStore.sqlite(database)
    const turns = yield* RcMap.make({ lookup: (_id: ThreadId) => Semaphore.make(1) })
    const wakes = yield* Queue.sliding<void>(1)
    const watched = new Map<ThreadId, Watch>()
    const stopping = new Map<ThreadId, WorkerStop>()
    const closed = new Map<string, { readonly id: ThreadId; readonly runId: RunId }>()
    let quiet = false

    const withCoordinator =
      (id: ThreadId) =>
      <A, Failure>(operation: Effect.Effect<A, Failure>) =>
        Effect.scoped(Effect.flatMap(RcMap.get(turns, id), (turn) => turn.withPermit(operation)))

    const read = (id: ThreadId) =>
      Effect.flatMap(ThreadStore, ({ read: events }) => events(id)).pipe(Effect.provide(store))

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
          yield* Effect.forEach(
            stale.inputs,
            (inputId) => execution.withdrawInput(worker, inputId),
            {
              discard: true,
            },
          )

          history = yield* read(worker)

          stale = projectStaleWork(history, live)
        }

        if (stale.run === undefined || (reason === 'Recovery' && isFailedRun(history))) {
          return history
        }

        const stopped = yield* execution.cancel(worker, stale.run)

        return Option.isSome(stopped) ? stopped.value.events : yield* read(worker)
      })

    const deliver = (
      coordinator: ThreadId,
      task: OpenTask,
      call: WorkerCall,
      attempted?: ReadonlySet<number>,
    ) =>
      Effect.gen(function* () {
        const { worker, inputId, text } = workerInput(call)

        if (attempted?.has(call.sequence)) {
          return Option.isSome(projectCallReply(yield* read(worker), call)) ? 'Replied' : 'Pending'
        }

        if (call._tag === 'TaskDelegated') {
          yield* Effect.flatMap(ThreadCatalog, ({ prepareWorker }) =>
            prepareWorker(worker, coordinator, call.settings),
          ).pipe(Effect.provide(catalog))
        }

        const saved = yield* read(worker)
        const events = yield* stopStaleWork(worker, saved, taskInputs(task), 'Delivery')

        if (Option.isSome(projectCallReply(events, call))) {
          return 'Replied'
        }

        if (submittedInput(events, inputId) === undefined) {
          yield* execution.submit({ id: worker, inputId, text, attachmentIds: [] }, call.account)

          return 'Pending'
        }

        if (projectPendingQuestion(events) !== undefined) {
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

    const inspect = (id: ThreadId, sequence: number, attempted?: ReadonlySet<number>) =>
      Effect.gen(function* () {
        const events = yield* read(id)

        const paused = isFailedRun(events)

        const pending = (paused ? [] : projectOpenTasks(events)).flatMap((task) =>
          task.pending ? [{ task, call: task.pending }] : [],
        )

        const calls = pending.map(({ call }) => call)
        const workers = calls.map(({ worker }) => worker)
        const revision = yield* revisionOf(sequence, workers)

        const deliveries = yield* Effect.forEach(
          pending,
          ({ task, call }) => deliver(id, task, call, attempted),
          { concurrency: 'unbounded' },
        )

        const resumable =
          !paused &&
          projectPendingQuestion(events) === undefined &&
          (deliveries.includes('Replied') || taskContinuation(events) === 'Ready')

        return {
          revision,
          workers,
          retryOnTick: new Set(
            calls.flatMap((call, index) =>
              deliveries[index] === 'Pending' ? [call.sequence] : [],
            ),
          ),
          running: workers.filter((_, index) => deliveries[index] === 'Running'),
          resumable,
          resumed: false,
        } satisfies Watch
      })

    const stopWorker = (worker: ThreadId, stop: WorkerStop, history?: ReadonlyArray<ThreadEvent>) =>
      Effect.gen(function* () {
        const events = yield* read(worker)

        const live = projectOpenTasks(history ?? (yield* read(stop.coordinator))).flatMap((task) =>
          task.task.worker === worker ? taskInputs(task) : [],
        )

        yield* stopStaleWork(worker, events, live, stop.reason)

        stopping.delete(worker)
      }).pipe(
        Effect.catchIf(
          (error) =>
            (error._tag === 'WorkspaceError' && error.reason === 'Busy') ||
            isReaderAdmissionFailure(error),
          () => Effect.sync(() => stopping.set(worker, stop)),
        ),
        Effect.catch((error) =>
          Effect.logWarning('Could not cancel a worker run.', { worker, error }).pipe(
            Effect.andThen(Effect.sync(() => stopping.delete(worker))),
          ),
        ),
      )

    const stopWorkers = (
      coordinator: ThreadId,
      events: ReadonlyArray<ThreadEvent>,
      runId: RunId,
    ) => {
      const workers = new Set(projectStoppedTasks(events, runId).map(({ worker }) => worker))

      return Effect.forEach(
        workers,
        (worker) => stopWorker(worker, { coordinator, reason: 'Closed' }, events),
        {
          concurrency: 'unbounded',
          discard: true,
        },
      )
    }

    const stopCancelledTasks = (id: ThreadId, runId?: RunId) =>
      Effect.gen(function* () {
        const events = yield* read(id)
        const run = runId ?? projectThreadRun(events).lastRunId

        if (run !== undefined) {
          yield* stopWorkers(id, events, run)
        }
      }).pipe(withCoordinator(id))

    const stopPendingWorker = (
      worker: ThreadId,
      coordinator: ThreadId,
      reason: 'Recovery' | 'Retry',
    ) =>
      Effect.gen(function* () {
        const stop = stopping.get(worker)

        if (stop !== undefined || reason === 'Recovery') {
          yield* stopWorker(worker, stop ?? { coordinator, reason: 'Recovery' })
        }
      }).pipe(withCoordinator(coordinator))

    const stopClosedTasks = Effect.suspend(() =>
      Effect.forEach(
        Array.from(closed),
        ([key, task]) =>
          Effect.gen(function* () {
            yield* stopCancelledTasks(task.id, task.runId)

            if (closed.get(key) === task) {
              closed.delete(key)
            }
          }),
        { discard: true },
      ),
    )

    const currentWatch = (id: ThreadId, sequence: number, reason: WatchReason) =>
      Effect.gen(function* () {
        const prior = watched.get(id)

        if (prior === undefined || (reason === 'Tick' && prior.retryOnTick.size > 0)) {
          return yield* inspect(id, sequence)
        }

        if (
          prior.running.every(execution.isRunning) &&
          prior.revision === (yield* revisionOf(sequence, prior.workers))
        ) {
          return prior
        }

        return yield* inspect(id, sequence, prior.retryOnTick)
      })

    const watchCoordinator = (id: ThreadId, sequence: number, reason: WatchReason) =>
      Effect.gen(function* () {
        if (execution.isRunning(id)) {
          return
        }

        const current = yield* currentWatch(id, sequence, reason)

        watched.set(id, current)

        if (current.resumable && (!current.resumed || reason === 'Tick')) {
          watched.set(id, { ...current, resumed: true })

          yield* execution.resume(id)
        }
      }).pipe(
        withCoordinator(id),
        Effect.catch((error) =>
          Effect.logWarning('Could not continue delegated tasks.', { id, error }),
        ),
      )

    const isIdle = (open: number) =>
      open === 0 && watched.size === 0 && stopping.size === 0 && closed.size === 0

    const reconcile = Effect.fnUntraced(
      function* (reason: WatchReason) {
        const open = yield* readOpenTaskRuns(database)

        if (isIdle(open.length)) {
          return true
        }

        const ids = new Set(open.map(({ threadId }) => threadId))

        for (const id of watched.keys()) {
          if (!ids.has(id)) {
            yield* stopCancelledTasks(id)

            watched.delete(id)
          }
        }

        if (stopping.size > 0) {
          yield* Effect.forEach(
            Array.from(stopping),
            ([worker, { coordinator }]) => stopPendingWorker(worker, coordinator, 'Retry'),
            { concurrency: 'unbounded', discard: true },
          )
        }

        if (closed.size > 0) {
          yield* stopClosedTasks
        }

        yield* Effect.forEach(
          open,
          ({ threadId, sequence }) => watchCoordinator(threadId, sequence, reason),
          {
            discard: true,
          },
        )

        return isIdle(open.length)
      },
      Effect.catch((error) =>
        Effect.as(Effect.logWarning('Could not continue delegated tasks.', { error }), false),
      ),
    )

    const notify = () => {
      Queue.offerUnsafe(wakes, undefined)
    }

    yield* onTaskCommit(database, notify)

    const wake = Effect.sync(() => {
      if (!storage || !quiet || !isIdle(0)) {
        notify()
      }
    })

    const stopAllWorkWithoutTask = readOpenWorkers(database).pipe(
      Effect.flatMap(
        Effect.forEach(
          ({ worker, coordinator }) => stopPendingWorker(worker, coordinator, 'Recovery'),
          { discard: true },
        ),
      ),
      Effect.catch((error) =>
        Effect.logWarning('Could not stop worker work without an open task.', { error }),
      ),
    )

    const watch = Effect.gen(function* () {
      if (storage) {
        yield* storage.monitor('tasks', notify)
      }

      yield* stopAllWorkWithoutTask

      const clock = yield* Clock.Clock
      const retry = pace(clock, 1_000_000_000n)
      const idlePoll = pace(clock, 5_000_000_000n)
      const safety = pace(clock, 60_000_000_000n)
      let confirmedIdle = false
      let idle = true
      let reason: WatchReason = 'Wake'

      while (true) {
        if (idle || reason === 'Tick') {
          retry.mark()
        }

        idlePoll.mark()

        safety.mark()

        quiet = false

        idle = yield* reconcile(reason)

        quiet = idle

        const poll = storage && confirmedIdle ? safety : idlePoll
        const remaining: bigint = (idle ? poll : retry).remaining()

        confirmedIdle = idle

        const notified =
          remaining > 0n &&
          Option.isSome(yield* Queue.take(wakes).pipe(Effect.timeoutOption(remaining)))

        reason = notified ? 'Wake' : 'Tick'
      }
    }).pipe(Effect.scoped)

    const cancel = (id: ThreadId, commit: Cancellation) =>
      Effect.gen(function* () {
        const found = yield* storedThread(database, id)

        if (Option.isNone(found)) {
          return yield* new WorkspaceError({ reason: 'NotFound' })
        }

        yield* Effect.gen(function* () {
          const result = yield* commit

          if (Option.isSome(result)) {
            watched.delete(id)

            yield* stopWorkers(id, result.value.events, result.value.runId)
          }

          yield* wake
        }).pipe(Effect.uninterruptible, withCoordinator(found.value.coordinator ?? id))
      })

    const taskFinished = (id: ThreadId, runId: RunId) => {
      closed.set(JSON.stringify([id, runId]), { id, runId })
    }

    return {
      cancel: (id: ThreadId, runId: RunId) => cancel(id, execution.cancel(id, runId)),
      cancelInput: (id: ThreadId, inputId: InputId) =>
        cancel(id, execution.cancelInput(id, inputId)),
      taskFinished,
      wake,
      watch,
    }
  })
