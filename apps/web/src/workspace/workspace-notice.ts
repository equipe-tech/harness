import type { ThreadId } from '@harness/contracts/ids'
import type { CreateThread, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Option } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'

type Result = AsyncResult.AsyncResult<unknown, WorkspaceError>

export const pendingBubble = <M>(h: Html.H<M>, text: string) =>
  h.p
    .key('pending')
    .class('message message-pending')
    .attrs({ role: 'status', 'aria-label': 'Pending user message' })
    .children(text)

export const preparation = (request: CreateThread | undefined) =>
  request?.checkout._tag === 'NewWorktree' || request?.checkout._tag === 'BranchWorktree'
    ? 'Preparing worktree…'
    : 'Starting chat…'

export const startingConversation = <M, R = never>(
  h: Html.H<M>,
  text: string | undefined,
  status:
    | string
    | {
        readonly failure: string
        readonly recovery?: View.Content<M, R> | undefined
        readonly retry: M | undefined
        readonly remove: M | undefined
      },
) =>
  h.section
    .class('timeline')
    .attrs({ 'aria-label': 'Conversation timeline', tabindex: '0' })
    .children(
      h.div.class('timeline-content').children(
        text !== undefined && pendingBubble(h, text),
        typeof status === 'string'
          ? h.p.class('workspace-notice').attr('role', 'status').children(status)
          : (status.recovery ??
              h.p.class('workspace-notice').attr('role', 'alert').children(status.failure)),
        typeof status !== 'string' &&
          status.retry !== undefined &&
          h.div.children(
            h.button
              .class(buttonClass({ variant: 'primary' }))
              .attr('type', 'button')
              .on('click', status.retry)
              .children('Retry'),
            status.remove !== undefined &&
              h.button
                .class(buttonClass({ variant: 'ghost' }))
                .attr('type', 'button')
                .on('click', status.remove)
                .children('Delete thread'),
          ),
      ),
    )

const threadFailure = (thread: Result) => {
  const reason = Option.getOrUndefined(AsyncResult.error(thread))?.reason

  if (reason === 'NotFound') {
    return 'This thread no longer exists.'
  }

  return reason === 'Unauthorized'
    ? 'Unlock Harness again to open this thread.'
    : 'Could not load the thread. Refresh to try again.'
}

const notice = (workspace: Result, thread: Result, id: ThreadId | null) => {
  if (AsyncResult.isFailure(workspace)) {
    return 'Could not load the workspace. Refresh to try again.'
  }

  if (id === null) {
    return 'No threads yet.'
  }

  return AsyncResult.isFailure(thread) ? threadFailure(thread) : undefined
}

const loadingSkeleton = <M>(h: Html.H<M>, label: string) =>
  h.div
    .class('timeline-loading')
    .attrs({ role: 'status', 'aria-label': label })
    .children(h.span, h.span, h.span)

export const workspaceNotice = <M>(
  h: Html.H<M>,
  workspace: Result,
  thread: Result,
  id: ThreadId | null,
  pending?: string,
) => {
  if (AsyncResult.isInitial(workspace)) {
    return loadingSkeleton(h, 'Loading workspace')
  }

  const text = notice(workspace, thread, id)

  if (text === undefined) {
    if (pending !== undefined) {
      return startingConversation(h, pending, 'Opening conversation…')
    }

    return loadingSkeleton(h, 'Loading thread')
  }

  const failed = AsyncResult.isFailure(thread) || AsyncResult.isFailure(workspace)

  return h.div
    .class('workspace-notice')
    .attr('role', failed ? 'alert' : 'status')
    .children(text)
}
