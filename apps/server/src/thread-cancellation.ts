import {
  cancelSavedInput,
  cancelSavedRun,
  inputRun,
  withdrawSavedInput,
} from '@harness/agent-loop/run-cancellation'
import { projectThreadRun } from '@harness/agent-loop/thread-status'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import type { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { readStoredThread, withThreadLock } from '@harness/thread-runtime/thread-runtime'
import { Effect, FileSystem, Option, Queue } from 'effect'
import type { Cause } from 'effect'

import { unavailable } from './workspace-unavailable.ts'

export type RunOwner = {
  readonly cancel: (runId: RunId) => Effect.Effect<void, WorkspaceError>
  readonly cancelInput: (inputId: InputId) => Effect.Effect<void, WorkspaceError>
  readonly withdrawInput: (inputId: InputId) => Effect.Effect<void, WorkspaceError>
}

export type CancelledRun = {
  readonly runId: RunId
  readonly events: ReadonlyArray<ThreadEvent>
}

type Target = (events: ReadonlyArray<ThreadEvent>) => RunId | undefined

const cancelledRun = (id: ThreadId, target: Target) =>
  Effect.flatMap(ThreadStore, (store) => store.read(id)).pipe(
    Effect.map((events) => {
      const runId = target(events)

      if (runId === undefined || projectThreadRun(events).lastRunId !== runId) {
        return Option.none<CancelledRun>()
      }

      return events.some((event) => event._tag === 'RunCancelled' && event.runId === runId)
        ? Option.some({ runId, events })
        : Option.none()
    }),
  )

export const makeThreadCancellation = <A>(options: {
  readonly database: string
  readonly fs: FileSystem.FileSystem
  readonly owner: (id: ThreadId) => RunOwner | undefined
  readonly isRunning: (id: ThreadId) => boolean
  readonly pausedInbox: (id: ThreadId) => Queue.Queue<A, Cause.Done> | undefined
  readonly ownershipChanged: (id: ThreadId) => void
}) => {
  const { database, fs } = options

  const cancelSaved = <R>(id: ThreadId, cancel: Effect.Effect<R, unknown, ThreadStore>) =>
    withThreadLock(
      database,
      id,
      cancel.pipe(Effect.provide(ThreadStore.sqlite(database)), Effect.mapError(unavailable)),
    ).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.catchTag('ThreadLockError', ({ reason }) =>
        Effect.fail(new WorkspaceError({ reason: reason === 'Busy' ? 'Busy' : 'Unavailable' })),
      ),
    )

  const cancelIn = (
    id: ThreadId,
    saved: Effect.Effect<void, unknown, ThreadStore>,
    owned: (owner: RunOwner) => Effect.Effect<void, WorkspaceError>,
    target?: Target,
  ) =>
    Effect.uninterruptible(
      Effect.gen(function* () {
        const found = yield* readStoredThread(database, id).pipe(Effect.mapError(unavailable))

        if (Option.isNone(found)) {
          return yield* new WorkspaceError({ reason: 'NotFound' })
        }

        const owner = options.owner(id)
        const outcome = target ? cancelledRun(id, target) : Effect.succeedNone

        if (owner === undefined) {
          if (options.isRunning(id)) {
            return yield* new WorkspaceError({ reason: 'Busy' })
          }

          const result = yield* cancelSaved(id, Effect.andThen(saved, outcome))

          options.ownershipChanged(id)

          return result
        }

        yield* owned(owner)

        const result = yield* outcome.pipe(
          Effect.provide(ThreadStore.sqlite(database)),
          Effect.mapError(unavailable),
        )

        const inbox = options.pausedInbox(id)

        if (inbox !== undefined && Option.isSome(result)) {
          yield* Queue.end(inbox)
        }

        return result
      }),
    )

  return {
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
      cancelIn(id, withdrawSavedInput(id, inputId), (owner) => owner.withdrawInput(inputId)).pipe(
        Effect.asVoid,
      ),
  }
}
