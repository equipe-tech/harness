import type { CreateThread, ThreadDetail } from '@harness/contracts/workspace-rpc'

import type { H } from './app-sheet.ts'
import { AppMessage, startupRetry } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { checkoutRecovery } from './workspace/components/CheckoutRecovery.ts'
import { failureCopy } from './workspace/new-chat-state.ts'
import type { PendingMessage } from './workspace/thread-draft.ts'
import { preparation, startingConversation } from './workspace/workspace-notice.ts'

const startupFailureCopy = {
  ...failureCopy,
  BranchNameConflict:
    'That name conflicts with an existing branch. Start a new chat with a different branch name, or resolve the conflict before retrying this chat.',
}

const startupFailure = ({ checkout }: CreateThread, reason: keyof typeof startupFailureCopy) => {
  if (checkout._tag === 'NewWorktree' && reason === 'RemoteMissing') {
    return `Could not find ${checkout.base} on a Git remote of this project. Push it, then retry, or start a new chat without Start from remote.`
  }

  if (checkout._tag !== 'BranchWorktree') {
    return startupFailureCopy[reason]
  }

  const { repository } = checkout

  if (reason === 'RemoteMissing' && repository !== undefined) {
    return `No Git remote of this project points to ${repository.owner}/${repository.name}. Add that remote, then retry.`
  }

  if (reason !== 'BranchNameConflict') {
    return startupFailureCopy[reason]
  }

  return repository === undefined
    ? 'Another worktree already has this branch. Remove that worktree, then retry.'
    : 'A local branch with this name follows another repository, or another worktree has it. Rename that branch or remove that worktree, then retry.'
}

const startupRecovery = (
  h: H,
  id: ThreadDetail['id'],
  { checkout }: CreateThread,
  reason: keyof typeof startupFailureCopy,
) =>
  checkout._tag === 'NewWorktree' && reason === 'RemoteUnavailable'
    ? undefined
    : checkoutRecovery(h, id, reason)

const promptText = (
  request: CreateThread | undefined,
  pending: typeof PendingMessage.Type | undefined,
) => {
  if (request === undefined) {
    return pending?.text
  }

  if (request.text.trim() !== '') {
    return request.text
  }

  return pending?.inputId === request.inputId ? pending.text : 'Image attachment'
}

export const threadStartup = (
  h: H,
  { id, startup }: ThreadDetail,
  retries: AppModel['startupRetries'],
  pending: typeof PendingMessage.Type | undefined,
  live: boolean,
) => {
  const text = promptText(startup?.request, pending)
  const retry = startupRetry(retries, id, startup?.revision)

  if (startup?.failure === undefined || retry === 'Pending') {
    return startingConversation(h, text, preparation(startup?.request))
  }

  const reason = retry ?? startup.failure

  if (!live) {
    return startingConversation(h, text, {
      failure: startupFailure(startup.request, reason),
      retry: undefined,
      remove: undefined,
    })
  }

  return startingConversation(h, text, {
    failure: startupFailure(startup.request, reason),
    recovery: startupRecovery(h, id, startup.request, reason),
    retry: AppMessage.RetriedStartup({
      id,
      inputId: startup.request.inputId,
      revision: startup.revision,
    }),
    remove: AppMessage.RequestedDelete({ id }),
  })
}
