import type { WorkspaceError } from '@harness/contracts/workspace-rpc'

import { accountGuidance, checkoutFailureText } from './checkout-failure.ts'

type Reason = WorkspaceError['reason']

const failureCopy = new Map<Reason, string>([
  ['InvalidInput', 'This answer could not be accepted. The question may be closed.'],
  ['InvalidSettings', 'Check this thread’s working folder and model settings before retrying.'],
  ['InvalidAccount', accountGuidance],
  ['Busy', 'This thread is busy. Try again in a moment.'],
  ['Archived', 'Unarchive the thread before replying.'],
  ['OpenRun', 'Another run is active. Wait for it to finish before retrying.'],
  ['NotFound', 'This thread no longer exists.'],
  ['Unauthorized', 'Unlock Harness again to answer.'],
  ['ReadOnly', 'This workspace is read-only.'],
])

export const decisionFailureOf = (reason: Reason) => {
  if (reason === 'Busy' || reason === 'InvalidInput') {
    return 'Conflict'
  }

  return reason === 'Unavailable' ? 'Uncertain' : null
}

export const answerFailureText = (reason: Reason, dismissed: boolean) =>
  checkoutFailureText(reason) ??
  failureCopy.get(reason) ??
  (dismissed
    ? 'Could not dismiss the question. Try again.'
    : 'Could not send the answer. Try again.')
