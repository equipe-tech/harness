import type { RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadOrigin } from '@harness/contracts/thread-event'

import { invitationRun } from './run-authority.ts'
import { queuedInputs } from './thread-projections.ts'

type Invitation = Pick<ThreadOrigin, 'request' | 'invitation'>

const matches = (
  origin: ThreadOrigin | undefined,
  source: ThreadId,
  { request, invitation }: Invitation,
) =>
  invitation !== undefined &&
  origin?.kind === 'Request' &&
  origin.request === request &&
  origin.thread === source &&
  origin.invitation === invitation

export const invitationOwnsRun = (
  events: ReadonlyArray<ThreadEvent>,
  runId: RunId,
  origin: ThreadOrigin,
) => {
  const peer = invitationRun(events, runId)

  return !peer?.takeover && matches(peer?.origin, origin.thread, origin)
}

export const queuedInvitationReports = (
  events: ReadonlyArray<ThreadEvent>,
  source: ThreadId,
  invitation: Invitation,
) =>
  queuedInputs(events).filter(
    ({ origin, background }) => background && matches(origin, source, invitation),
  )
