import {
  cancelSavedInput,
  cancelSavedRun,
  inputRun,
  withdrawSavedInput,
} from '@harness/agent-loop/run-cancellation'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import type { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { readStoredThread, withThreadLock } from '@harness/thread-runtime/thread-runtime'
import { Effect, FileSystem, Option, Queue } from 'effect'
import type { Cause } from 'effect'

import { savedEvents } from './thread-attempt.ts'

export type RunOwner = {
  readonly cancel: (runId: RunId) => Effect.Effect<void, WorkspaceError>
  readonly cancelInput: (inputId: InputId) => Effect.Effect<void, WorkspaceError>
  readonly withdrawInput: (inputId: InputId) => Effect.Effect<void, WorkspaceError>
}

const unavailable = () => new WorkspaceError({ reason: 'Unavailable' })

const cancelled = (events: ReadonlyArray<ThreadEvent>, runId: RunId) =>
  events.some((event) => event._tag === 'RunCancelled' && event.runId === runId)

export const makeThreadCancellation = <A>(options: {
  readonly database: string
  readonly fs: FileSystem.FileSystem
  readonly owner: (id: ThreadId) => RunOwner | undefined
  readonly isRunning: (id: ThreadId) => boolean
  readonly pausedInbox: (id: ThreadId) => Queue.Queue<A, Cause.Done> | undefined
  readonly ownershipChanged: (id: ThreadId) => void
}) => {
  const { database, fs } = options

  const cancelSaved = (id: ThreadId, cancel: Effect.Effect<void, unknown, ThreadStore>) =>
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
    target: (events: ReadonlyArray<ThreadEvent>) => RunId | undefined,
  ) =>
    Effect.uninterruptible(
      Effect.gen(function* () {
        const found = yield* readStoredThread(database, id).pipe(Effect.mapError(unavailable))

        if (Option.isNone(found)) {
          return yield* new WorkspaceError({ reason: 'NotFound' })
        }

        const owner = options.owner(id)

        if (owner === undefined) {
          if (options.isRunning(id)) {
            return yield* new WorkspaceError({ reason: 'Busy' })
          }

          yield* cancelSaved(id, saved)

          options.ownershipChanged(id)

          return
        }

        yield* owned(owner)

        const events = yield* savedEvents(database, id).pipe(Effect.mapError(unavailable))
        const runId = target(events)

        if (runId === undefined || !cancelled(events, runId)) {
          return
        }

        const inbox = options.pausedInbox(id)

        if (inbox !== undefined) {
          yield* Queue.end(inbox)
        }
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
      cancelIn(
        id,
        withdrawSavedInput(id, inputId),
        (owner) => owner.withdrawInput(inputId),
        () => undefined,
      ),
  }
}
