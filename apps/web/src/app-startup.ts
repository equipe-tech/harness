import type { CreateThread, ThreadDetail } from '@harness/contracts/workspace-rpc'

import type { H } from './app-sheet.ts'
import { AppMessage, startupRetry } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { failureCopy } from './workspace/new-chat-state.ts'
import type { PendingMessage } from './workspace/thread-draft.ts'
import { preparation, startingConversation } from './workspace/workspace-notice.ts'

const startupFailureCopy = {
  ...failureCopy,
  BranchNameConflict:
    'That name conflicts with an existing branch. Start a new chat with a different branch name, or resolve the conflict before retrying this chat.',
}

const startupFailure = (request: CreateThread, reason: keyof typeof startupFailureCopy) =>
  reason === 'BranchNameConflict' && request.checkout._tag === 'BranchWorktree'
    ? 'Another worktree already has this branch. Remove that worktree, then retry.'
    : startupFailureCopy[reason]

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

  return startingConversation(h, text, {
    failure: startupFailure(startup.request, retry ?? startup.failure),
    retry: live
      ? AppMessage.RetriedStartup({
          id,
          inputId: startup.request.inputId,
          revision: startup.revision,
        })
      : undefined,
    remove: live ? AppMessage.RequestedDelete({ id }) : undefined,
  })
}
