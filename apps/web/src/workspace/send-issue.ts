import { ThreadId } from '@harness/contracts/ids'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'

import type { DraftFailure } from './thread-draft.ts'

export const environmentPlace = {
  thread: Schema.optionalKey(ThreadId),
  sideChat: Schema.optionalKey(ThreadId),
  project: Schema.optionalKey(Schema.NonEmptyString),
  group: Schema.optionalKey(Schema.NonEmptyString),
  newChat: Schema.optionalKey(Schema.Literal(true)),
}

export const SendIssue = Schema.Struct({
  key: Schema.String,
  state: Schema.Literals(['Failed', 'Unconfirmed']),
  title: Schema.NullOr(Schema.String),
  target: Schema.Struct(environmentPlace),
})

export type SendIssue = typeof SendIssue.Type

const sendPrefix = 'send:'

export const sendKey = (target: string, inputId: string) => `${sendPrefix}${target}:${inputId}`

export const isSendAlert = (key: string) => key.startsWith(sendPrefix)

export const failedState = (
  reason: typeof DraftFailure.Type | WorkspaceError['reason'],
): SendIssue['state'] => (reason === 'Unavailable' ? 'Unconfirmed' : 'Failed')

export const sendIssueLabel = ({ state, target }: Pick<SendIssue, 'state' | 'target'>) => {
  if (target.newChat) {
    return state === 'Failed' ? 'Could not start chat' : 'New chat not confirmed'
  }

  return state === 'Failed' ? 'Could not send message' : 'Message not confirmed'
}
