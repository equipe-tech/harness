import type { ParticipantMessage } from '@harness/contracts/participants'
import { threadInputLength } from '@harness/contracts/workspace-rpc'
import type { ThreadSummary, WorkspaceError } from '@harness/contracts/workspace-rpc'

import { accountGuidance, checkoutFailureText } from './checkout-failure.ts'
import { unsavedMessage } from './message-draft.ts'
import type { AttemptFailure, RecipientBlock, TextProblem } from './participants.ts'

type Reason = WorkspaceError['reason']

export const collaborationOff =
  '"Let agents work with other threads" is off, so you can’t add participants, message them or share their answers.'

const shared: Partial<Record<Reason, string>> = {
  ServerOutdated: 'The Harness server is older than this page. Update it, then try again.',
  InvalidAccount: accountGuidance,
}

export const deniedText = (collaboration: boolean) =>
  collaboration
    ? 'Harness did not allow this. Try again, or unlock Harness again if it still fails.'
    : collaborationOff

const adding: Partial<Record<Reason, string>> = {
  ...shared,
  Unavailable: 'Could not confirm that the participant was added. Try again to check.',
  NotFound: 'The participant or this thread is no longer available. Add a new participant.',
  Busy: 'This thread is still starting. Try again in a moment.',
  Archived: 'Unarchive this thread to add participants.',
  InvalidSettings: 'This model or folder is not available. Choose another model and try again.',
}

export const addingFailureText = (reason: AttemptFailure) =>
  reason === 'Unsaved'
    ? 'Participant not added. Free up browser storage or allow site data, then try again.'
    : (adding[reason] ?? checkoutFailureText(reason) ?? 'Could not add the participant. Try again.')

export const messageFailureText = (reason: AttemptFailure, title: string) => {
  switch (reason) {
    case 'Unsaved':
      return unsavedMessage
    case 'Unavailable':
      return 'Could not confirm that the message was sent. Try again to check.'
    case 'Busy':
      return `${title} is busy. Try again when it is idle.`
    case 'NotFound':
    case 'Archived':
      return `${title} is no longer available in this conversation.`
    default:
      return (
        shared[reason] ??
        checkoutFailureText(reason) ??
        `${title} could not take this message. Edit it or try again.`
      )
  }
}

export const shareFailureText = (reason: Reason, title: string) => {
  switch (reason) {
    case 'Unavailable':
      return 'Could not confirm that the answer was shared. Try again to check.'
    case 'Busy':
      return `${title} has too many unread messages. Try again after it reads them.`
    case 'NotFound':
      return 'This answer is no longer available to share.'
    default:
      return shared[reason] ?? 'Could not share the answer. Try again.'
  }
}

const problems: Record<Exclude<TextProblem, 'Empty'>, string> = {
  TooLong: `Shorten the message to ${threadInputLength.toLocaleString('en-US')} characters.`,
  Reference: 'Remove the references to threads and groups to send this message.',
}

export const textProblemText = (problem: TextProblem | undefined) =>
  problem === undefined || problem === 'Empty' ? undefined : problems[problem]

export const recipientBlockText: Record<RecipientBlock, (title: string) => string> = {
  Question: (title) => `${title} is waiting for your answer in its own thread.`,
  Working: (title) => `${title} is working. Send when it finishes.`,
  Waiting: (title) => `${title} is waiting for other work to finish.`,
  Paused: (title) => `${title} is paused. Continue it in its own thread.`,
}

export const messageState: Record<
  ParticipantMessage['state'],
  { readonly label: string; readonly status: ThreadSummary['status'] }
> = {
  Queued: { label: 'Queued', status: 'Idle' },
  Running: { label: 'Running', status: 'Running' },
  Waiting: { label: 'Waiting', status: 'Waiting' },
  Completed: { label: 'Finished without a reply', status: 'Done' },
  Failed: { label: 'Failed', status: 'Failed' },
  Cancelled: { label: 'Stopped', status: 'Idle' },
  Paused: { label: 'Paused', status: 'Idle' },
  TakenOver: { label: 'Continued in its own thread', status: 'Idle' },
}
