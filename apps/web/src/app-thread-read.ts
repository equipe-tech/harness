import { AsyncResult } from 'effect/reactivity'

import type { ThreadResult, WorkspaceResult } from './app-sheet.ts'
import { foreground } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { coversThread } from './workspace/inbox.ts'
import { heldUnreadResult } from './workspace/thread-changes.ts'
import { connectedWorkspace } from './workspace/workspace-connection.ts'

export const heldUnread = (state: AppModel, thread: ThreadResult) =>
  AsyncResult.isSuccess(thread) && heldUnreadResult(state.heldUnread, thread.value)

export const canAcknowledge = (state: AppModel, workspace: WorkspaceResult, thread: ThreadResult) =>
  foreground(state) &&
  !coversThread(state) &&
  connectedWorkspace(workspace) !== undefined &&
  !thread.waiting &&
  !heldUnread(state, thread)
