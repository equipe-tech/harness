import type { ThreadId } from '@harness/contracts/ids'
import { AsyncResult } from 'effect/reactivity'

export const workspaceNotice = (
  workspace: AsyncResult.AsyncResult<unknown, unknown>,
  thread: AsyncResult.AsyncResult<unknown, unknown>,
  id: ThreadId | null,
) => {
  if (AsyncResult.isFailure(workspace)) {
    return 'Could not load the workspace. Refresh to try again.'
  }

  if (AsyncResult.isInitial(workspace)) {
    return 'Loading workspace…'
  }

  if (id === null) {
    return 'No threads yet.'
  }

  if (AsyncResult.isFailure(thread)) {
    return 'Could not load the thread. Refresh to try again.'
  }

  return 'Loading thread…'
}
