import type { RunId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect } from 'effect'

export type ContinuationClaim = {
  readonly runId: RunId
  readonly acquire: Effect.Effect<void, WorkspaceError>
  readonly progress: (event: ThreadEvent) => boolean
}

const continued = (event: ThreadEvent, claim: ContinuationClaim) =>
  'runId' in event &&
  event.runId === claim.runId &&
  event._tag !== 'RunCancelled' &&
  event._tag !== 'RunPaused'

export const confirmClaim = (
  claim: ContinuationClaim | undefined,
  started: Deferred.Deferred<void, WorkspaceError>,
  event: ThreadEvent,
) => {
  if (claim !== undefined && claim.progress(event) && !Deferred.isDoneUnsafe(started)) {
    Deferred.doneUnsafe(
      started,
      continued(event, claim)
        ? Effect.void
        : Effect.fail(new WorkspaceError({ reason: 'InvalidInput' })),
    )
  }
}
