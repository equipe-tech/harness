import type { CreateThread, ThreadDetail } from '@harness/contracts/workspace-rpc'

import type { H } from './app-sheet.ts'
import { AppMessage, startupRetry } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { checkoutRecovery } from './workspace/components/CheckoutRecovery.ts'
import { disabledComposer } from './workspace/components/DisabledComposer.ts'
import { environmentBanner } from './workspace/components/EnvironmentNotice.ts'
import { threadSetup } from './workspace/components/ThreadSetup.ts'
import { hostedThread, isDisconnected, isRemote } from './workspace/environments.ts'
import { remoteStartFailures } from './workspace/new-chat-destination.ts'
import { failureCopy } from './workspace/new-chat-state.ts'
import { startupBranch } from './workspace/starting-chat.ts'
import type { PendingMessage } from './workspace/thread-draft.ts'
import { startingConversation } from './workspace/workspace-notice.ts'

const startupFailureCopy = {
  ...failureCopy,
  BranchNameConflict:
    'That name conflicts with an existing branch. Start a new chat with a different branch name, or resolve the conflict before retrying this chat.',
}

const startupFailure = (
  { checkout, remoteProject }: CreateThread,
  reason: keyof typeof startupFailureCopy,
) => {
  if (remoteProject !== undefined) {
    return remoteStartFailures[reason] ?? startupFailureCopy[reason]
  }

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
  { checkout, remoteProject }: CreateThread,
  reason: keyof typeof startupFailureCopy,
) =>
  remoteProject !== undefined || (checkout._tag === 'NewWorktree' && reason === 'RemoteUnavailable')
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

type Startup = NonNullable<ThreadDetail['startup']>

const failedSetup = (
  h: H,
  id: ThreadDetail['id'],
  { request, progress, revision }: Startup,
  reason: keyof typeof startupFailureCopy,
  live: boolean,
) => {
  const copy = h.p.attr('role', 'alert').children(startupFailure(request, reason))

  if (!live) {
    return threadSetup(h, request.checkout, progress, { reason: copy })
  }

  return threadSetup(h, request.checkout, progress, {
    reason: startupRecovery(h, id, request, reason) ?? copy,
    actions: {
      retry: AppMessage.RetriedStartup({ id, inputId: request.inputId, revision }),
      remove: request.remoteProject === undefined && AppMessage.RequestedDelete({ id }),
    },
  })
}

const threadStartup = (
  h: H,
  { id, startup, lastActivityAt }: ThreadDetail,
  retries: AppModel['startupRetries'],
  pending: typeof PendingMessage.Type | undefined,
  live: boolean,
) => {
  const text = promptText(startup?.request, pending)
  const retry = startupRetry(retries, id, startup?.revision)

  const conversation = (setup: ReturnType<typeof failedSetup>) =>
    startingConversation(h, text, setup, lastActivityAt)

  if (startup === undefined) {
    return conversation(threadSetup(h, { _tag: 'Current' }, undefined))
  }

  const { request, failure, progress } = startup

  if (retry === 'Pending') {
    return conversation(threadSetup(h, request.checkout, undefined))
  }

  if (failure === undefined) {
    return conversation(threadSetup(h, request.checkout, progress))
  }

  return conversation(failedSetup(h, id, startup, retry ?? failure, live))
}

export const startupView = (
  h: H,
  thread: ThreadDetail,
  state: AppModel,
  pending: typeof PendingMessage.Type | undefined,
  live: boolean,
) => {
  const branch = startupBranch(thread, state.starting)

  return [
    threadStartup(h, thread, state.startupRetries, pending, live && !isDisconnected(state)),
    disabledComposer(
      h,
      {
        ...hostedThread(state, thread),
        ...(branch !== undefined && { branch }),
        remote: isRemote(state),
      },
      environmentBanner(h, state),
    ),
  ]
}
