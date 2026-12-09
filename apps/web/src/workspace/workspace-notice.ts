import type { ThreadId } from '@harness/contracts/ids'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Option } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import type { Html } from 'effect/ui/html'

type Result = AsyncResult.AsyncResult<unknown, WorkspaceError>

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

  if (AsyncResult.isInitial(workspace)) {
    return 'Loading workspace…'
  }

  if (id === null) {
    return 'No threads yet.'
  }

  return AsyncResult.isFailure(thread) ? threadFailure(thread) : undefined
}

export const workspaceNotice = <M>(
  h: Html.H<M>,
  workspace: Result,
  thread: Result,
  id: ThreadId | null,
) => {
  const text = notice(workspace, thread, id)

  if (text === undefined) {
    return h.div
      .class('timeline-loading')
      .attrs({ role: 'status', 'aria-label': 'Loading thread' })
      .children(h.span, h.span, h.span)
  }

  const failed = AsyncResult.isFailure(thread) || AsyncResult.isFailure(workspace)

  return h.div
    .class('workspace-notice')
    .attr('role', failed ? 'alert' : 'status')
    .children(text)
}
