import type { AgentLoop } from '@harness/agent-loop/agent-loop'
import { commitQueueChange } from '@harness/agent-loop/queue-changes'
import type { QueueChanged, QueueRequest } from '@harness/agent-loop/queue-changes'
import {
  cancelledRun,
  cancelSavedAgent,
  cancelSavedInput,
  cancelSavedRun,
  inputRun,
  ownedCancellation,
  withdrawSavedInput,
} from '@harness/agent-loop/run-cancellation'
import type {
  AgentCancellation,
  AgentCancellationResult,
  CancelledRun,
  RunTarget,
} from '@harness/agent-loop/run-cancellation'
import type { CoordinationGuard } from '@harness/agent-loop/thread-input'
import { commitNotice } from '@harness/agent-loop/thread-notices'
import type { NoticeReceipt, ThreadNotice } from '@harness/agent-loop/thread-notices'
import { isReaderAdmissionFailure, ThreadStore } from '@harness/agent-loop/thread-store'
import type { ThreadStoreError } from '@harness/agent-loop/thread-store'
import type { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadAuthority, ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Effect, Option, Queue, Semaphore } from 'effect'
import type { Cause, FileSystem, Scope } from 'effect'

import type { AgentDelivery } from './agent-delivery.ts'
import { rejectInput } from './input-rejection.ts'
import type { makeRequestWaitCancellation } from './request-wait-cancellation.ts'
import { withAttachments } from './thread-attachments.ts'

type OwnerOperation<R = void> = Effect.Effect<R, ThreadStoreError | WorkspaceError>

export type RunOwner = {
  readonly changeQueue?: (request: QueueRequest) => OwnerOperation<QueueChanged>
  readonly signalRead?: Effect.Effect<void>
  readonly cancelAgent?: (target: AgentCancellation) => OwnerOperation<AgentCancellationResult>
  readonly cancel: (target: RunTarget) => OwnerOperation
  readonly cancelInput: (inputId: InputId) => OwnerOperation
  readonly withdrawInput: (inputId: InputId) => OwnerOperation
  readonly steer?: (
    submission: Parameters<AgentLoop['Service']['steer']>[1],
  ) => ReturnType<AgentLoop['Service']['steer']>
  readonly queueNotice?: (
    notice: ThreadNotice,
    guard: CoordinationGuard,
  ) => OwnerOperation<NoticeReceipt>
}

const ifAvailable = <R, E>(semaphore: Semaphore.Semaphore, operation: Effect.Effect<R, E>) =>
  semaphore
    .withPermitsIfAvailable(1)(operation)
    .pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.fail(new WorkspaceError({ reason: 'Busy' })),
          onSome: Effect.succeed,
        }),
      ),
    )

export const registerRunOwner = Effect.fnUntraced(function* (
  owners: Map<ThreadId, RunOwner>,
  id: ThreadId,
  loop: AgentLoop['Service'],
) {
  const cancellations = yield* Semaphore.make(1)

  const currentOwner = <R>(operation: OwnerOperation<R>) =>
    Effect.suspend((): OwnerOperation<R> =>
      owners.get(id) === owner ? operation : Effect.fail(new WorkspaceError({ reason: 'Busy' })),
    )

  const whileOwned = <R>(operation: OwnerOperation<R>) =>
    cancellations.withPermit(currentOwner(operation))

  const owner: RunOwner = {
    signalRead: loop.signalRead(id),
    cancel: (target) => whileOwned(loop.cancel(id, target)),
    cancelInput: (inputId) => whileOwned(loop.cancelInput(id, inputId)),
    withdrawInput: (inputId) => whileOwned(loop.withdrawInput(id, inputId)),
    cancelAgent: (target) => whileOwned(loop.cancelAgent(id, target)),
    changeQueue: (request) => whileOwned(rejectInput(loop.changeQueue(id, request))),
    steer: (submission) =>
      cancellations.withPermit(
        Effect.suspend(() =>
          owners.get(id) === owner ? loop.steer(id, submission) : Effect.succeedNone,
        ),
      ),
    queueNotice: (notice, guard) =>
      ifAvailable(
        cancellations,
        currentOwner(
          loop
            .queueNotice(id, notice, guard)
            .pipe(
              Effect.flatMap((receipt) =>
                receipt === 'busy'
                  ? Effect.fail(new WorkspaceError({ reason: 'Busy' }))
                  : Effect.succeed(receipt),
              ),
            ),
        ),
      ),
  }

  yield* Effect.addFinalizer(() => {
    owners.delete(id)

    return cancellations.withPermit(Effect.void)
  })

  owners.set(id, owner)
})

type Target = (events: ReadonlyArray<ThreadEvent>) => RunId | undefined

const untouched = new Set<unknown>(['denied', 'unchanged', 'refused', 'repeated', 'full'])

export const ownerError = (error: unknown) =>
  error instanceof WorkspaceError
    ? error
    : new WorkspaceError({ reason: isReaderAdmissionFailure(error) ? 'Busy' : 'Unavailable' })

export const makeThreadCancellation = <A>(options: {
  readonly database: string
  readonly read: ThreadCatalog['Service']['read']
  readonly authority: ThreadAuthority
  readonly owner: (id: ThreadId) => RunOwner | undefined
  readonly isRunning: (id: ThreadId) => boolean
  readonly pausedInbox: (id: ThreadId) => Queue.Queue<A, Cause.Done> | undefined
  readonly ownershipChanged: (id: ThreadId) => void
}) => {
  const { database, authority } = options

  const cancelSaved = <R>(
    id: ThreadId,
    cancel: Effect.Effect<R, ThreadStoreError | WorkspaceError, ThreadStore>,
  ) =>
    authority
      .withOwnership(id, () =>
        cancel.pipe(Effect.provide(ThreadStore.sqlite(database)), Effect.mapError(ownerError)),
      )
      .pipe(
        Effect.catchTag('ThreadLockError', ({ reason }) =>
          Effect.fail(new WorkspaceError({ reason })),
        ),
      )

  const withOwner = <
    R extends Option.Option<CancelledRun> | AgentCancellationResult | NoticeReceipt | QueueChanged,
  >(
    id: ThreadId,
    saved: Effect.Effect<R, ThreadStoreError | WorkspaceError, ThreadStore>,
    owned: (owner: RunOwner) => OwnerOperation<R>,
    save = cancelSaved<R>,
  ) =>
    Effect.uninterruptible(
      Effect.gen(function* () {
        const found = yield* options.read(id).pipe(Effect.mapError(ownerError))

        if (Option.isNone(found)) {
          return yield* new WorkspaceError({ reason: 'NotFound' })
        }

        const owner = options.owner(id)

        if (owner === undefined) {
          if (options.isRunning(id)) {
            return yield* new WorkspaceError({ reason: 'Busy' })
          }

          const result = yield* save(id, saved)

          if (!untouched.has(result)) {
            options.ownershipChanged(id)
          }

          return result
        }

        return yield* owned(owner).pipe(Effect.mapError(ownerError))
      }),
    )

  const cancelIn = (
    id: ThreadId,
    saved: Effect.Effect<Option.Option<CancelledRun>, ThreadStoreError, ThreadStore>,
    owned: (owner: RunOwner) => OwnerOperation,
    target?: Target,
  ) =>
    withOwner(id, saved, (owner) =>
      Effect.gen(function* () {
        let result = yield* ownedCancellation(owned(owner))

        if (target && Option.isNone(result)) {
          const events = yield* ThreadStore.use((store) => store.read(id)).pipe(
            Effect.provide(ThreadStore.sqlite(database)),
          )

          result = cancelledRun(events, target(events))
        }

        const inbox = options.pausedInbox(id)

        if (inbox !== undefined && Option.isSome(result) && options.owner(id) === owner) {
          yield* Queue.end(inbox)
        }

        return result
      }),
    )

  return {
    changeQueue: (id: ThreadId, request: QueueRequest, fs: FileSystem.FileSystem) =>
      withOwner(
        id,
        Effect.gen(function* () {
          const store = yield* ThreadStore

          const { outcome, interrupt } = yield* rejectInput(
            withAttachments(database, fs, (attachments) =>
              commitQueueChange(store, id, request, attachments),
            ),
          )

          return { outcome, starts: interrupt }
        }),
        (owner) =>
          owner.changeQueue?.(request) ?? Effect.fail(new WorkspaceError({ reason: 'Busy' })),
      ),
    queueNotice: (
      id: ThreadId,
      notice: ThreadNotice,
      guard: CoordinationGuard,
      ownerTurn: Effect.Effect<Semaphore.Semaphore, never, Scope.Scope>,
    ) =>
      withOwner(
        id,
        Effect.flatMap(ThreadStore, (store) => commitNotice(store, id, notice, guard)),
        (owner) =>
          owner.queueNotice?.(notice, guard) ?? Effect.fail(new WorkspaceError({ reason: 'Busy' })),
        (recipient, saved) =>
          Effect.scoped(
            Effect.flatMap(ownerTurn, (turn) => ifAvailable(turn, cancelSaved(recipient, saved))),
          ),
      ),
    cancelAgent: (id: ThreadId, target: AgentCancellation) =>
      withOwner(
        id,
        cancelSavedAgent(id, target),
        (owner) =>
          owner.cancelAgent?.(target) ?? Effect.fail(new WorkspaceError({ reason: 'Busy' })),
      ),
    cancelRun: (id: ThreadId, target: RunTarget) =>
      cancelIn(
        id,
        cancelSavedRun(id, target),
        (owner) => owner.cancel(target),
        typeof target === 'string' ? () => target : undefined,
      ).pipe(
        Effect.filterOrFail(
          (result) => typeof target === 'string' || Option.isSome(result),
          () => new WorkspaceError({ reason: options.isRunning(id) ? 'Busy' : 'InvalidInput' }),
        ),
      ),
    cancelInput: (id: ThreadId, inputId: InputId) =>
      cancelIn(
        id,
        cancelSavedInput(id, inputId),
        (owner) => owner.cancelInput(inputId),
        (events) => Option.getOrUndefined(inputRun(events, inputId)),
      ),
    withdrawInput: (id: ThreadId, inputId: InputId) =>
      cancelIn(id, Effect.as(withdrawSavedInput(id, inputId), Option.none()), (owner) =>
        owner.withdrawInput(inputId),
      ).pipe(Effect.asVoid),
  }
}

export const cancelAgentWork =
  (
    cancelAgent: ReturnType<typeof makeThreadCancellation>['cancelAgent'],
    cancelRequestWaits: ReturnType<typeof makeRequestWaitCancellation>,
    tasks: {
      readonly taskFinished: (id: ThreadId, runId: RunId) => void
      readonly wake: Effect.Effect<void>
    },
  ): AgentDelivery['cancelAgent'] =>
  (id, inputId, requester) =>
    Effect.gen(function* () {
      const result = yield* cancelAgent(id, { inputId, requester })

      if (result === 'denied') {
        return yield* new WorkspaceError({ reason: 'Unauthorized' })
      }

      if (result === 'unchanged' && requester && !requester.queuedOnly) {
        return yield* cancelRequestWaits(id, inputId, requester.source)
      }

      if (typeof result === 'string') {
        return result
      }

      tasks.taskFinished(id, result.runId)

      yield* tasks.wake

      return 'cancelled'
    })
