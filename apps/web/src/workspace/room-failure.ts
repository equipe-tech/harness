import type { ThreadId } from '@harness/contracts/ids'
import { RoomError, RoomFailure } from '@harness/contracts/room'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'

import { unsavedMessage } from './message-draft.ts'

export const RoomPostFailure = Schema.Union([
  RoomFailure,
  Schema.Struct({ reason: Schema.Literal('Unsaved') }),
])

export const RoomReason = Schema.Union([RoomError.fields.reason, WorkspaceError.fields.reason])

type Reason = typeof RoomReason.Type

export const uncertain = ({ reason }: RoomFailure) => reason === 'Unavailable' || reason === 'Busy'

const unconfirmed = 'Could not confirm the post. Retry checks the same one.'
const changeFailed = 'Could not change the room. Try again.'

export const collaborationOff =
  '"Let agents work with other threads" is off, so nobody can post here.'

export const tooLong = 'Shorten the post to 2,000 characters.'
export const tooManyMentions = 'Mention up to 8 members.'

export const leftGroupText = (names: ReadonlyArray<string>) =>
  names.length === 1
    ? `${names[0]} left the group. Remove the mention to post.`
    : `${names.join(', ')} left the group. Remove their mentions to post.`

const shared: Partial<Record<Reason, string>> = {
  CollaborationOff: collaborationOff,
  ServerOutdated: 'The Harness server is older than this page. Update it, then try again.',
}

const change: Partial<Record<Reason, string>> = {
  ...shared,
  Split:
    'Some threads of this group are in another project. Bring them into one project, then turn on the room.',
  Changed: 'New posts arrived. Check them before you turn the room off.',
  NotMember: 'This group no longer exists.',
}

const post: Partial<Record<Reason, string>> = {
  ...shared,
  TooLong: tooLong,
  TooManyMentions: tooManyMentions,
  Unavailable: unconfirmed,
  Busy: unconfirmed,
}

export const roomChangeFailureText = (reason: Reason) =>
  reason === 'Off' ? undefined : (change[reason] ?? changeFailed)

export const roomBudgetFailureText = (reason: Reason) =>
  reason === 'Changed' ? 'This room was replaced. Choose again.' : changeFailed

export const roomPostFailureText = (
  failure: typeof RoomPostFailure.Type | null,
  title: (id: ThreadId) => string,
) => {
  if (failure === null) {
    return 'This post may not have been sent.'
  }

  if (failure.reason === 'Unsaved') {
    return unsavedMessage
  }

  if (failure._tag === 'RoomError' && failure.reason === 'NotMember' && failure.threads?.length) {
    return leftGroupText(failure.threads.map(title))
  }

  return failure.reason === 'Off'
    ? undefined
    : (post[failure.reason] ?? 'This post could not be accepted.')
}

export const roomResendFailureText = (failure: RoomFailure, title: (id: ThreadId) => string) => {
  if (failure.reason === 'NotMember') {
    return roomPostFailureText(failure, title)
  }

  return shared[failure.reason] ?? 'Could not send it again. Try again.'
}
