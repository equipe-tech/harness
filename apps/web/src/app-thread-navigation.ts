import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail, Workspace, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { AsyncResult } from 'effect/reactivity'
import { Command } from 'effect/ui'

import { AppDef } from './app-definition.ts'
import { defaultThread, liveSidebar, selectedId, threadListed } from './app-queries.ts'
import { isComposing } from './app-sheet.ts'
import type { AppModel } from './app-state.ts'
import type { ArchiveAdvance } from './workspace/components/ThreadArchive.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { adjacentThread, sidebarOrder } from './workspace/sidebar-order.ts'
import { closedPanel } from './workspace/worker-panel.ts'

type WorkspaceResult = AsyncResult.AsyncResult<Workspace, WorkspaceError>

type Queries = {
  readonly workspace: WorkspaceResult
  readonly thread: AsyncResult.AsyncResult<ThreadDetail, WorkspaceError>
}

const openedThread = (id: ThreadId | null) => ({
  selected: id,
  panelOpen: false,
  composing: false,
  threadOptions: false,
  workerPanel: closedPanel,
  settings: null,
  modelMenu: null,
})

const shownThreadId = (workspace: WorkspaceResult, model: AppModel, initial: ThreadId | null) => {
  const selected = selectedId(workspace, model, initial) ?? null

  return isComposing(workspace, model.composing, selected) ? null : selected
}

export const showsThread = (
  workspace: WorkspaceResult,
  model: AppModel,
  initial: ThreadId | null,
  id: ThreadId,
) =>
  AsyncResult.isSuccess(workspace) &&
  model.settings === null &&
  shownThreadId(workspace, model, initial) === id

const shownSidebarOrder = (
  workspace: Workspace,
  thread: Queries['thread'],
  model: AppModel,
  selected: ThreadId | null,
) => sidebarOrder(liveSidebar(workspace, thread, selected), model)

const successor = (
  workspace: Workspace,
  thread: Queries['thread'],
  model: AppModel,
  id: ThreadId,
) => {
  const order = shownSidebarOrder(workspace, thread, model, id).filter(
    (entry) => entry.id === id || model.archives[entry.id]?.sending !== true,
  )

  return order.some((entry) => entry.id === id)
    ? (adjacentThread(order, id, 'Next') ?? adjacentThread(order, id, 'Previous') ?? null)
    : null
}

export const archiveAdvance = (
  { workspace, thread }: Queries,
  model: AppModel,
  initial: ThreadId | null,
  id: ThreadId,
): ArchiveAdvance | undefined => {
  if (!AsyncResult.isSuccess(workspace) || !showsThread(workspace, model, initial, id)) {
    return undefined
  }

  const archived = workspace.value.threads.find((entry) => entry.id === id)

  return (
    archived && {
      id,
      project: archived.project,
      next: successor(workspace.value, thread, model, id),
    }
  )
}

export const pickedThread = AppDef.update('PickedThread', ($, { id }) => {
  const { workspace } = $.queries

  if (AsyncResult.isSuccess(workspace) && id !== $.model.created && !threadListed(workspace, id)) {
    return $.model
  }

  const shown =
    AsyncResult.isSuccess(workspace) && $.model.settings === null
      ? shownThreadId(workspace, $.model, $.props.selected)
      : null

  return $.evolve(openedThread(id)).run(
    RememberThread.make(shown === id ? { id, replace: true } : { id }).pipe(Command.asNoop),
  )
})

const restoredThread = (
  workspace: AsyncResult.AsyncResult<Workspace, WorkspaceError>,
  created: ThreadId | null,
  id: ThreadId | null,
) =>
  !AsyncResult.isSuccess(workspace) ||
  (id !== null && (id === created || threadListed(workspace, id)))
    ? id
    : (defaultThread(workspace.value) ?? null)

const restoredThreadFromHistory = AppDef.update('RestoredThreadFromHistory', ($, { id }) =>
  $.evolve(openedThread(restoredThread($.queries.workspace, $.model.created, id))),
)

const steppedThread = AppDef.update('SteppedThread', ($, { step }) => {
  const { workspace, thread } = $.queries

  if (!AsyncResult.isSuccess(workspace)) {
    return $.model
  }

  const selected = selectedId(workspace, $.model, $.props.selected) ?? null
  const shown = shownThreadId(workspace, $.model, $.props.selected)

  const id = adjacentThread(
    shownSidebarOrder(workspace.value, thread, $.model, selected),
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
