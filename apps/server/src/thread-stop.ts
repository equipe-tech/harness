import { projectThreadRun } from '@harness/agent-loop/thread-status'
import type { RunId, ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Effect, Schedule } from 'effect'

import { savedEvents } from './thread-attempt.ts'
import { unavailable } from './workspace-unavailable.ts'

export const released = { schedule: Schedule.spaced('25 millis'), times: 400 }

export const makeThreadStop = (options: {
  readonly database: string
  readonly authority: ThreadAuthority
  readonly isRunning: (id: ThreadId) => boolean
  readonly cancel: (id: ThreadId, runId: RunId) => Effect.Effect<void, WorkspaceError>
}) => {
  const { database, authority, isRunning, cancel } = options

  const openRun = (id: ThreadId) =>
    savedEvents(database, id).pipe(
      Effect.map((events) => projectThreadRun(events).runId),
      Effect.mapError(unavailable),
    )

  const confirmStopped = (id: ThreadId) =>
    authority
      .withOwnership(id, () =>
        Effect.flatMap(openRun(id), (runId) =>
          runId === undefined ? Effect.void : Effect.fail(new WorkspaceError({ reason: 'Busy' })),
        ),
      )
      .pipe(
        Effect.catchTag('ThreadLockError', ({ reason }) =>
          Effect.fail(new WorkspaceError({ reason })),
        ),
      )

  return (id: ThreadId) =>
    Effect.gen(function* () {
      const runId = yield* openRun(id)

      if (runId !== undefined) {
        yield* cancel(id, runId)
      }

      if (isRunning(id)) {
        return yield* new WorkspaceError({ reason: 'Busy' })
      }

      yield* confirmStopped(id)
    }).pipe(Effect.retry({ ...released, while: ({ reason }) => reason === 'Busy' }))
}
