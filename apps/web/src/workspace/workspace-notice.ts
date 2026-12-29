import type { ThreadId } from '@harness/contracts/ids'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Option } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { messageTime } from './components/MessageTime.ts'

type Result = AsyncResult.AsyncResult<unknown, WorkspaceError>

export const pendingBubble = <M>(h: Html.H<M>, text: string) =>
  h.p
    .key('pending')
    .class('message message-pending')
    .attrs({ role: 'status', 'aria-label': 'Pending user message' })
    .children(text)

export const startingConversation = <M, R = never>(
  h: Html.H<M>,
  text: string | undefined,
  status: View.Content<M, R>,
  startedAt: number | null = null,
) =>
  h.section
    .class('timeline')
    .attrs({ 'aria-label': 'Conversation timeline', tabindex: '0' })
    .children(
      h.div
        .class('timeline-content timeline-starting')
        .children(
          startedAt === null
            ? h.div.class('timeline-time').attr('aria-hidden', 'true').children('\u00a0')
            : messageTime(h, startedAt).class('timeline-time'),
          text !== undefined && pendingBubble(h, text),
          status,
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
      return startingConversation(
        h,
        pending,
        h.p
          .class('working-line')
          .attr('role', 'status')
          .children(h.span.class('working-text').children('Opening conversation…')),
      )
    }

    return loadingSkeleton(h, 'Loading thread')
  }

  const failed = AsyncResult.isFailure(thread) || AsyncResult.isFailure(workspace)

  return h.div
    .class('workspace-notice')
    .attr('role', failed ? 'alert' : 'status')
    .children(text)
}
