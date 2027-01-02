import type { MemberStopAttempt } from '@harness/agent-loop/member-stop'
import type { RunId, ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadAuthority, ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Effect, Schedule } from 'effect'

import { unavailable } from './workspace-unavailable.ts'

export const released = { schedule: Schedule.spaced('25 millis'), times: 400 }

const retryBusy = <A>(work: Effect.Effect<A, WorkspaceError>) =>
  Effect.retry(work, { ...released, while: ({ reason }) => reason === 'Busy' })

export const makeThreadStop = (options: {
  readonly catalog: Pick<ThreadCatalog['Service'], 'openRun'>
  readonly authority: ThreadAuthority
  readonly isRunning: (id: ThreadId) => boolean
  readonly cancel: (id: ThreadId, runId: RunId) => Effect.Effect<void, WorkspaceError>
  readonly stopMember: (
    id: ThreadId,
    since: number,
  ) => Effect.Effect<MemberStopAttempt, WorkspaceError>
}) => {
  const { catalog, authority, isRunning, cancel, stopMember } = options

  const openRun = (id: ThreadId) => catalog.openRun(id).pipe(Effect.mapError(unavailable))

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

  const stop = (id: ThreadId) =>
    Effect.gen(function* () {
      const runId = yield* openRun(id)

      if (runId !== undefined) {
        yield* cancel(id, runId)
      }

      if (isRunning(id)) {
        return yield* new WorkspaceError({ reason: 'Busy' })
      }

      yield* confirmStopped(id)
    }).pipe(retryBusy)

  const stopTeamMember = (id: ThreadId, since: number) =>
    Effect.gen(function* () {
      const result = yield* stopMember(id, since)

      if (typeof result === 'object') {
        yield* cancel(id, result.running)
      }

      return typeof result === 'object' || result === 'Busy'
        ? yield* new WorkspaceError({ reason: 'Busy' })
        : result
    }).pipe(retryBusy)

  return { stop, stopMember: stopTeamMember }
}
