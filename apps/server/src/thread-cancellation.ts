import type { AgentLoop } from '@harness/agent-loop/agent-loop'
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
} from '@harness/agent-loop/run-cancellation'
import { isReaderAdmissionFailure, ThreadStore } from '@harness/agent-loop/thread-store'
import type { ThreadStoreError } from '@harness/agent-loop/thread-store'
import type { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { readStoredThread } from '@harness/thread-runtime/thread-runtime'
import type { ThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Effect, Option, Queue, Semaphore } from 'effect'
import type { Cause } from 'effect'

type OwnerOperation<R = void> = Effect.Effect<R, ThreadStoreError | WorkspaceError>

export type RunOwner = {
  readonly cancelAgent?: (target: AgentCancellation) => OwnerOperation<AgentCancellationResult>
  readonly cancel: (runId: RunId) => OwnerOperation
  readonly cancelInput: (inputId: InputId) => OwnerOperation
  readonly withdrawInput: (inputId: InputId) => OwnerOperation
}

export const registerRunOwner = Effect.fnUntraced(function* (
  owners: Map<ThreadId, RunOwner>,
  id: ThreadId,
  loop: AgentLoop['Service'],
) {
  const cancellations = yield* Semaphore.make(1)

  const whileOwned = <R>(operation: OwnerOperation<R>) =>
    cancellations.withPermit(
      Effect.suspend((): OwnerOperation<R> =>
        owners.get(id) === owner ? operation : Effect.fail(new WorkspaceError({ reason: 'Busy' })),
      ),
    )

  const owner: RunOwner = {
    cancel: (runId) => whileOwned(loop.cancel(id, runId)),
    cancelInput: (inputId) => whileOwned(loop.cancelInput(id, inputId)),
    withdrawInput: (inputId) => whileOwned(loop.withdrawInput(id, inputId)),
    cancelAgent: (target) => whileOwned(loop.cancelAgent(id, target)),
  }

  yield* Effect.addFinalizer(() => {
    owners.delete(id)

    return cancellations.withPermit(Effect.void)
  })

  owners.set(id, owner)
})

type Target = (events: ReadonlyArray<ThreadEvent>) => RunId | undefined

const cancellationError = (error: unknown) =>
  error instanceof WorkspaceError
    ? error
    : new WorkspaceError({ reason: isReaderAdmissionFailure(error) ? 'Busy' : 'Unavailable' })

export const makeThreadCancellation = <A>(options: {
  readonly database: string
  readonly authority: ThreadAuthority
  readonly owner: (id: ThreadId) => RunOwner | undefined
  readonly isRunning: (id: ThreadId) => boolean
  readonly pausedInbox: (id: ThreadId) => Queue.Queue<A, Cause.Done> | undefined
  readonly ownershipChanged: (id: ThreadId) => void
}) => {
  const { database, authority } = options

  const cancelSaved = <R>(id: ThreadId, cancel: Effect.Effect<R, ThreadStoreError, ThreadStore>) =>
    authority
      .withOwnership(id, () =>
        cancel.pipe(
          Effect.provide(ThreadStore.sqlite(database)),
          Effect.mapError(cancellationError),
        ),
      )
      .pipe(
        Effect.catchTag('ThreadLockError', ({ reason }) =>
          Effect.fail(new WorkspaceError({ reason })),
        ),
      )

  const withOwner = <R extends Option.Option<CancelledRun> | AgentCancellationResult>(
    id: ThreadId,
    saved: Effect.Effect<R, ThreadStoreError, ThreadStore>,
    owned: (owner: RunOwner) => OwnerOperation<R>,
  ) =>
    Effect.uninterruptible(
      Effect.gen(function* () {
        const found = yield* readStoredThread(database, id).pipe(Effect.mapError(cancellationError))

        if (Option.isNone(found)) {
          return yield* new WorkspaceError({ reason: 'NotFound' })
        }

        const owner = options.owner(id)

        if (owner === undefined) {
          if (options.isRunning(id)) {
            return yield* new WorkspaceError({ reason: 'Busy' })
          }

          const result = yield* cancelSaved(id, saved)

          if (result !== 'denied' && result !== 'unchanged') {
            options.ownershipChanged(id)
          }

          return result
        }

        return yield* owned(owner).pipe(Effect.mapError(cancellationError))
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
    cancelAgent: (id: ThreadId, target: AgentCancellation) =>
      withOwner(
        id,
        cancelSavedAgent(id, target),
        (owner) =>
          owner.cancelAgent?.(target) ?? Effect.fail(new WorkspaceError({ reason: 'Busy' })),
      ),
    cancelRun: (id: ThreadId, runId: RunId) =>
      cancelIn(
        id,
        cancelSavedRun(id, runId),
        (owner) => owner.cancel(runId),
        () => runId,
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
