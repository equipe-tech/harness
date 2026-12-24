import { AsyncResult } from 'effect/reactivity'

import type { ThreadResult, WorkspaceResult } from './app-sheet.ts'
import { foreground } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { heldUnreadResult } from './workspace/thread-changes.ts'

export const heldUnread = (state: AppModel, thread: ThreadResult) =>
  AsyncResult.isSuccess(thread) && heldUnreadResult(state.heldUnread, thread.value)

export const canAcknowledge = (state: AppModel, workspace: WorkspaceResult, thread: ThreadResult) =>
  foreground(state) &&
  state.settings === null &&
  AsyncResult.isSuccess(workspace) &&
  !workspace.value.reconnecting &&
  !workspace.value.preview &&
  !thread.waiting &&
  !heldUnread(state, thread)
