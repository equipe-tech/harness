import {
  projectCallReply,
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
import type { DelegatedTask, OpenTask, WorkerCall } from '@harness/agent-loop/thread-status'
import {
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

import { makeCoordinatorPasses } from './coordinator-passes.ts'
import type { TaskWorktrees } from './task-worktrees.ts'
import { storedThread } from './thread-attempt.ts'
import { pace } from './thread-changes.ts'
import { isFailedRun, makeWorkerStops, stoppedTasks } from './worker-stops.ts'
import type { Cancellation, WorkerCancellation } from './worker-stops.ts'

type TaskExecution = WorkerCancellation & {
  readonly checkouts: Pick<TaskWorktrees, 'place' | 'begin' | 'recover'>
  readonly submit: (
    request: SubmitThreadInput,
    account?: string,
  ) => Effect.Effect<InputId, WorkspaceError>
  readonly resume: (id: ThreadId) => Effect.Effect<void>
  readonly cancelInput: (id: ThreadId, inputId: InputId) => Cancellation
  readonly isRunning: (id: ThreadId) => boolean
  readonly attemptOf: (id: ThreadId) => object | undefined
}

type WatchReason = 'Wake' | 'Tick'

type Watch = {
  readonly sequence: number
  readonly attempt: object | undefined
  readonly revision: string
  readonly workers: ReadonlyArray<ThreadId>
  readonly retryOnTick: ReadonlySet<number>
  readonly running: ReadonlyArray<ThreadId>
  readonly resumable: boolean
  readonly resumed: boolean
}

const concurrentDeliveries = 8

const deliverableCalls = (events: ReadonlyArray<ThreadEvent>) =>
  (isFailedRun(events) ? [] : projectOpenTasks(events)).flatMap((task) =>
    task.pending ? [{ task, call: task.pending }] : [],
  )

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
    const closed = new Map<string, { readonly id: ThreadId; readonly runId: RunId }>()

    const withCoordinator =
      (id: ThreadId) =>
      <A, Failure>(operation: Effect.Effect<A, Failure>) =>
        Effect.scoped(Effect.flatMap(RcMap.get(turns, id), (turn) => turn.withPermit(operation)))

    const read = (id: ThreadId) =>
      Effect.flatMap(ThreadStore, ({ read: events }) => events(id)).pipe(Effect.provide(store))

    const reads = yield* Semaphore.make(concurrentDeliveries)
    const starts = yield* Semaphore.make(concurrentDeliveries)
    const readInPass = (id: ThreadId) => reads.withPermit(read(id))

    const stops = makeWorkerStops(execution, read)

    const prepare = Effect.fnUntraced(function* (coordinator: ThreadId, call: DelegatedTask) {
      const checkout = call.isolation
        ? yield* execution.checkouts.place(coordinator, call.worker)
        : undefined

      yield* Effect.flatMap(ThreadCatalog, ({ prepareWorker }) =>
        prepareWorker(call.worker, coordinator, { ...call, checkout }),
      ).pipe(Effect.provide(catalog))
    }, Semaphore.withPermit(reads))

    const whilePending = <E2>(
      coordinator: ThreadId,
      { sequence }: WorkerCall,
      start: Effect.Effect<unknown, E2>,
    ) =>
      Effect.gen(function* () {
        const calls = deliverableCalls(yield* readInPass(coordinator))

        if (!calls.some(({ call }) => call.sequence === sequence)) {
          return 'Skipped' as const
        }

        yield* start

        return 'Pending' as const
      }).pipe(Semaphore.withPermit(starts))

    const startable = (coordinator: ThreadId, { task }: OpenTask, call: WorkerCall) =>
      task.isolation ? execution.checkouts.begin(coordinator, task, call) : Effect.succeed(true)

    const deliver = (
      coordinator: ThreadId,
      task: OpenTask,
      call: WorkerCall,
      attempted?: ReadonlySet<number>,
    ) =>
      Effect.gen(function* () {
        const { worker, inputId, text } = workerInput(call)

        if (attempted?.has(call.sequence)) {
          return Option.isSome(projectCallReply(yield* readInPass(worker), call))
            ? 'Replied'
            : 'Pending'
        }

        if (call._tag === 'TaskDelegated') {
          yield* prepare(coordinator, call)
        }

        const saved = yield* readInPass(worker)
        const events = yield* stops.stopStaleWork(worker, saved, taskInputs(task), 'Delivery')

        if (Option.isSome(projectCallReply(events, call))) {
          return 'Replied'
        }

        if (!(yield* startable(coordinator, task, call))) {
          yield* stops.stopStaleWork(worker, events, [], 'Delivery')

          return 'Replied'
        }

        if (submittedInput(events, inputId) === undefined) {
          const request = { id: worker, inputId, text, attachmentIds: [] }

          return yield* whilePending(coordinator, call, execution.submit(request, call.account))
        }

        if (projectPendingQuestion(events) !== undefined) {
          return 'Saved'
        }

        if (execution.isRunning(worker)) {
          return 'Running'
        }

        return yield* whilePending(coordinator, call, execution.resume(worker))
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
        Semaphore.withPermit(reads),
        Effect.map((progress) =>
          [
            sequence,
            ...workers.map(
              (worker) => progress.find(({ threadId }) => threadId === worker)?.sequence ?? 0,
            ),
          ].join(':'),
        ),
      )

    const inspect = (
      id: ThreadId,
      { sequence, attempt }: Pick<Watch, 'sequence' | 'attempt'>,
      attempted?: ReadonlySet<number>,
    ) =>
      Effect.gen(function* () {
        const events = yield* readInPass(id)

        const paused = isFailedRun(events)

        const pending = deliverableCalls(events)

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
          sequence,
          attempt,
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

    const stopWorkers = (
      coordinator: ThreadId,
      events: ReadonlyArray<ThreadEvent>,
      runId: RunId,
    ) => {
      return Effect.forEach(
        stoppedTasks(events, runId),
        ([worker, task]) =>
          stops.stopClosedTask(worker, { coordinator, reason: 'Closed', task }, events),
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
        const stop = stops.pending(worker)

        if (stop !== undefined || reason === 'Recovery') {
          yield* stops.stopWorker(worker, stop ?? { coordinator, reason: 'Recovery' })
        }
      }).pipe(withCoordinator(coordinator))

    const retryStops = (id: ThreadId, reason: WatchReason) =>
      Effect.forEach(
        stops.due(reason === 'Tick').filter(([, { coordinator }]) => coordinator === id),
        ([worker]) => stopPendingWorker(worker, id, 'Retry'),
        { concurrency: 'unbounded', discard: true },
      )

    const stopClosedTasks = (id: ThreadId) =>
      Effect.forEach(
        Array.from(closed).filter(([, task]) => task.id === id),
        ([key, task]) =>
          Effect.gen(function* () {
            yield* stopCancelledTasks(task.id, task.runId)

            if (closed.get(key) === task) {
              closed.delete(key)
            }
          }),
        { discard: true },
      )

    const currentWatch = (id: ThreadId, sequence: number, reason: WatchReason, running: boolean) =>
      Effect.gen(function* () {
        const prior = watched.get(id)
        const seen = { sequence, attempt: execution.attemptOf(id) }

        if (prior === undefined || (reason === 'Tick' && prior.retryOnTick.size > 0)) {
          return yield* inspect(id, seen)
        }

        const held = running && prior.attempt === seen.attempt

        if (
          prior.running.every(execution.isRunning) &&
          prior.revision === (yield* revisionOf(held ? prior.sequence : sequence, prior.workers))
        ) {
          return prior
        }

        return yield* inspect(id, seen, prior.retryOnTick)
      })

    const watchCoordinator = (id: ThreadId, sequence: number, reason: WatchReason) =>
      Effect.gen(function* () {
        const running = execution.isRunning(id)
        const current = yield* currentWatch(id, sequence, reason, running)

        watched.set(id, current)

        if (!running && current.resumable && (!current.resumed || reason === 'Tick')) {
          watched.set(id, { ...current, resumed: true })

          yield* execution.resume(id)
        }
      }).pipe(
        withCoordinator(id),
        Effect.catch((error) =>
          Effect.logWarning('Could not continue delegated tasks.', { id, error }),
        ),
      )

    const passes = makeCoordinatorPasses((id, { sequence, reason }) =>
      Effect.gen(function* () {
        if (sequence === undefined && watched.has(id)) {
          yield* stopCancelledTasks(id)

          watched.delete(id)
        }

        yield* retryStops(id, reason)

        yield* stopClosedTasks(id)

        if (sequence !== undefined) {
          yield* watchCoordinator(id, sequence, reason)
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning('Could not continue delegated tasks.', { id, cause }),
        ),
      ),
    )

    const unsettled = () =>
      new Set([
        ...passes.active(),
        ...watched.keys(),
        ...stops.coordinators(),
        ...Array.from(closed.values(), ({ id }) => id),
      ])

    const reconcile = Effect.fnUntraced(
      function* (reason: WatchReason) {
        const open = yield* readOpenTaskRuns(database)
        const sequences = new Map(open.map(({ threadId, sequence }) => [threadId, sequence]))
        const ids = unsettled().union(sequences)

        for (const id of ids) {
          yield* passes.request(id, { sequence: sequences.get(id), reason })
        }

        return ids.size === 0
      },
      Effect.catch((error) =>
        Effect.as(Effect.logWarning('Could not continue delegated tasks.', { error }), false),
      ),
    )

    const notify = () => {
      Queue.offerUnsafe(wakes, undefined)
    }

    yield* onTaskCommit(database, notify)

    const wake = Effect.sync(notify)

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

      yield* Effect.forkChild(execution.checkouts.recover)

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

        idle = yield* reconcile(reason)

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
