import type { RunTarget } from '@harness/agent-loop/run-cancellation'
import { projectCallReply, taskInputs, workerInput } from '@harness/agent-loop/task-delegation'
import { serverDatabase } from '@harness/agent-loop/thread-database'
import { submittedInput } from '@harness/agent-loop/thread-projections'
import { projectPendingQuestion, projectThreadRun } from '@harness/agent-loop/thread-status'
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
import { isWorker, readOpenWorkers, ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Clock, Effect, Option, Queue, RcMap, Semaphore } from 'effect'
import type { Layer } from 'effect'

import { makeWorkerWithdrawals } from './board-worker-withdrawals.ts'
import { RunHolds } from './interrupted-runs.ts'
import { makeCanResume, makeWorkerAdmission, parkedResumption } from './parked-resumption.ts'
import type { ParkedResumption, WorkerAdmission } from './parked-resumption.ts'
import type { TaskWorktrees } from './task-worktrees.ts'
import { storedThread } from './thread-attempt.ts'
import { pace } from './thread-changes.ts'
import type { ThreadLookup } from './thread-lookup.ts'
import { deliverableCalls, isFailedRun, makeWorkerStops, stoppedTasks } from './worker-stops.ts'
import type { Cancellation, WorkerCancellation } from './worker-stops.ts'
import { makeWorktreeSetups } from './worktree-setups.ts'

type TaskExecution = WorkerCancellation & {
  readonly checkouts: Pick<TaskWorktrees, 'place' | 'begin' | 'recover'> &
    Partial<Pick<TaskWorktrees, 'startFailure'>>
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

const concurrentDeliveries = 32

type Watch = ParkedResumption & {
  readonly sequence: number
  readonly attempt: object | undefined
  readonly revision: string
  readonly workers: ReadonlyArray<ThreadId>
  readonly retryOnTick: ReadonlySet<number>
  readonly running: ReadonlyArray<ThreadId>
  readonly settingUp: ReadonlyArray<number>
  readonly resumed: boolean
}

export const makeDelegatedTasks = <E>(
  database: string,
  catalog: Layer.Layer<ThreadCatalog, E>,
  execution: TaskExecution,
  stored: ThreadLookup = (id) => storedThread(database, id),
  teamPlanning = false,
) =>
  Effect.gen(function* () {
    const storage = yield* serverDatabase(database)
    const store = ThreadStore.sqlite(database)
    const { held } = yield* RunHolds
    const canResume = makeCanResume(database, held, teamPlanning)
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

    const stops = makeWorkerStops(execution, read)

    const notify = () => {
      Queue.offerUnsafe(wakes, undefined)
    }

    const setups = yield* makeWorktreeSetups(execution.checkouts.begin, notify)
    const withdrawals = makeWorkerWithdrawals(database, execution.checkouts, setups, read)

    const prepare = Effect.fnUntraced(function* (coordinator: ThreadId, call: DelegatedTask) {
      const checkout = call.isolation
        ? yield* execution.checkouts.place(coordinator, call.worker)
        : undefined

      yield* Effect.flatMap(ThreadCatalog, ({ prepareWorker }) =>
        prepareWorker(call.worker, coordinator, { ...call, checkout }),
      ).pipe(Effect.provide(catalog))
    })

    const workerAdmission = makeWorkerAdmission(database, teamPlanning, read)

    const start = (
      coordinator: ThreadId,
      task: OpenTask,
      call: WorkerCall,
      admission: WorkerAdmission,
    ) =>
      Effect.gen(function* () {
        const { worker, inputId, text } = workerInput(call)

        if (call._tag === 'TaskDelegated') {
          yield* prepare(coordinator, call)
        }

        const saved = yield* read(worker)
        const events = yield* stops.stopStaleWork(worker, saved, taskInputs(task), 'Delivery')

        if (Option.isSome(projectCallReply(events, call))) {
          return 'Replied'
        }

        const submitted = submittedInput(events, inputId) !== undefined

        if (submitted && projectPendingQuestion(events) !== undefined) {
          return 'Saved'
        }

        if (submitted && execution.isRunning(worker)) {
          return 'Running'
        }

        const advance = () => setups.advance(coordinator, task.task, call)

        const setup = yield* task.task.isolation ? admission.prepare(advance) : advance()

        if (setup === 'Refused') {
          yield* stops.stopStaleWork(worker, events, [], 'Delivery')

          return 'Replied'
        }

        if (setup !== 'Ready') {
          return setup
        }

        const request = { id: worker, inputId, text, attachmentIds: [] }

        return yield* admission.deliver(() =>
          Effect.as(
            submitted ? execution.resume(worker) : execution.submit(request, call.account),
            'Pending' as const,
          ),
        )
      })

    const deliver = (
      coordinator: ThreadId,
      task: OpenTask,
      call: WorkerCall,
      events: ReadonlyArray<ThreadEvent>,
      attempted?: ReadonlySet<number>,
    ) =>
      Effect.gen(function* () {
        const waiting = setups.settingUp(call.worker)
          ? 'SettingUp'
          : attempted?.has(call.sequence) && 'Pending'

        if (waiting) {
          return Option.isSome(projectCallReply(yield* read(call.worker), call))
            ? 'Replied'
            : waiting
        }

        const admission = workerAdmission(coordinator, call, events)

        return yield* admission.prepare(() => start(coordinator, task, call, admission))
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

    const inspect = (
      id: ThreadId,
      { sequence, attempt }: Pick<Watch, 'sequence' | 'attempt'>,
      attempted?: ReadonlySet<number>,
    ) =>
      Effect.gen(function* () {
        const events = yield* read(id)

        yield* withdrawals(id, events)

        const paused = isFailedRun(events)

        const pending = deliverableCalls(events)

        const calls = pending.map(({ call }) => call)
        const workers = calls.map(({ worker }) => worker)

        setups.settle(id, calls)

        const revision = yield* revisionOf(sequence, workers)

        const deliveries = yield* Effect.forEach(
          pending,
          ({ task, call }) => deliver(id, task, call, events, attempted),
          { concurrency: concurrentDeliveries },
        )

        const settingUp = calls.flatMap((call, index) =>
          deliveries[index] === 'SettingUp' ? [call.sequence] : [],
        )

        const settled =
          !paused && settingUp.length === 0 && projectPendingQuestion(events) === undefined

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
          settingUp,
          ...(settled
            ? parkedResumption(events, deliveries.includes('Replied'))
            : { resumable: false, noticed: false, parked: false }),
          resumed: false,
        } satisfies Watch
      })

    const taskFinished = (id: ThreadId, runId: RunId) => {
      closed.set(JSON.stringify([id, runId]), { id, runId })
    }

    const stopWorkers = (coordinator: ThreadId, events: ReadonlyArray<ThreadEvent>, runId: RunId) =>
      Effect.forEach(
        stoppedTasks(events, runId),
        ([worker, task]) =>
          setups.settingUp(worker)
            ? Effect.sync(() => taskFinished(coordinator, runId))
            : stops.stopClosedTask(worker, { coordinator, reason: 'Closed', task }, events),
        { concurrency: 'unbounded', discard: true },
      )

    const stopCancelledTasks = (id: ThreadId, runId?: RunId) =>
      Effect.gen(function* () {
        const events = yield* read(id)
        const run = runId ?? projectThreadRun(events).lastRunId

        if (run !== undefined) {
          yield* stopWorkers(id, events, run)

          yield* withdrawals(id, events)
        }
      }).pipe(withCoordinator(id))

    const stopPendingWorker = (
      worker: ThreadId,
      coordinator: ThreadId,
      reason: 'Recovery' | 'Retry',
    ) =>
      Effect.gen(function* () {
        const stop = stops.pending(worker)

        if (!setups.settingUp(worker) && (stop !== undefined || reason === 'Recovery')) {
          yield* stops.stopWorker(worker, stop ?? { coordinator, reason: 'Recovery' })
        }
      }).pipe(withCoordinator(coordinator))

    const retryStops = (reason: WatchReason) =>
      Effect.forEach(
        stops.due(reason === 'Tick'),
        ([worker, { coordinator }]) => stopPendingWorker(worker, coordinator, 'Retry'),
        { concurrency: 'unbounded', discard: true },
      )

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
          prior.settingUp.every((call) => setups.held(id, call)) &&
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

        const due = !running && (!current.resumed || reason === 'Tick')

        if (due && (yield* canResume(id, current))) {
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
      open === 0 && watched.size === 0 && stops.size() === 0 && closed.size === 0

    const reconcile = Effect.fnUntraced(
      function* (reason: WatchReason) {
        const open = yield* readOpenTaskRuns(database)

        if (isIdle(open.length)) {
          return true
        }

        const ids = new Set(open.map(({ threadId }) => threadId))

        setups.forget(({ coordinator }) => !ids.has(coordinator))

        for (const id of watched.keys()) {
          if (!ids.has(id)) {
            yield* stopCancelledTasks(id)

            watched.delete(id)
          }
        }

        if (stops.size() > 0) {
          yield* retryStops(reason)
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
        const found = yield* stored(id)

        if (Option.isNone(found)) {
          return yield* new WorkspaceError({ reason: 'NotFound' })
        }

        const { coordinator } = found.value
        const turn = coordinator !== null && isWorker(found.value) ? coordinator : id

        yield* Effect.gen(function* () {
          const result = yield* commit

          if (Option.isSome(result)) {
            watched.delete(id)

            yield* stopWorkers(id, result.value.events, result.value.runId)
          }

          yield* wake
        }).pipe(Effect.uninterruptible, withCoordinator(turn))
      })

    return {
      cancel: (id: ThreadId, target: RunTarget) => cancel(id, execution.cancel(id, target)),
      cancelInput: (id: ThreadId, inputId: InputId) =>
        cancel(id, execution.cancelInput(id, inputId)),
      taskFinished,
      wake,
      watch,
    }
  })
