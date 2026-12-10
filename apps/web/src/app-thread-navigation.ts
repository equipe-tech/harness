import type { ThreadId } from '@harness/contracts/ids'
import type { Workspace, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { AsyncResult } from 'effect/reactivity'
import { Command } from 'effect/ui'

import { AppDef } from './app-definition.ts'
import { liveSidebar, selectedId } from './app-queries.ts'
import { isComposing } from './app-sheet.ts'
import type { AppModel } from './app-state.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { adjacentThread, sidebarOrder } from './workspace/sidebar-order.ts'
import { closedPanel } from './workspace/worker-panel.ts'

const openedThread = (id: ThreadId | null) => ({
  selected: id,
  created: null,
  panelOpen: false,
  composing: false,
  threadOptions: false,
  workerPanel: closedPanel,
  settings: null,
  modelMenu: null,
})

const shownThreadId = (
  workspace: AsyncResult.AsyncResult<Workspace, WorkspaceError>,
  model: AppModel,
  initial: ThreadId | null,
) => {
  const selected = selectedId(workspace, model, initial) ?? null

  return isComposing(workspace, model.composing, selected) ? null : selected
}

const pickedThread = AppDef.update('PickedThread', ($, { id }) => {
  const { workspace } = $.queries

  const shown =
    AsyncResult.isSuccess(workspace) && $.model.settings === null
      ? shownThreadId(workspace, $.model, $.props.selected)
      : null

  return $.evolve(openedThread(id)).run(
    RememberThread.make(shown === id ? { id, replace: true } : { id }).pipe(Command.asNoop),
  )
})

const restoredThreadFromHistory = AppDef.update('RestoredThreadFromHistory', ($, { id }) =>
  $.evolve(openedThread(id)),
)

const steppedThread = AppDef.update('SteppedThread', ($, { step }) => {
  const { workspace, thread } = $.queries

  if (!AsyncResult.isSuccess(workspace)) {
    return $.model
  }

  const selected = selectedId(workspace, $.model, $.props.selected) ?? null
  const shown = shownThreadId(workspace, $.model, $.props.selected)

  const id = adjacentThread(
    sidebarOrder(liveSidebar(workspace.value, thread, selected), $.model),
    shown,
    step,
  )

  return id === undefined
    ? $.model
    : $.evolve(openedThread(id)).run(RememberThread.make({ id }).pipe(Command.asNoop))
})

export const threadNavigationUpdates = {
  PickedThread: pickedThread,
  RestoredThreadFromHistory: restoredThreadFromHistory,
  SteppedThread: steppedThread,
}
