import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail, Workspace, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { AsyncResult } from 'effect/reactivity'
import { Command } from 'effect/ui'

import { AppDef } from './app-definition.ts'
import { defaultThread, liveSidebar, selectedId, shownThread, threadListed } from './app-queries.ts'
import { isComposing } from './app-sheet.ts'
import type { AppModel } from './app-state.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { adjacentThread, sidebarOrder } from './workspace/sidebar-order.ts'
import { deletingThread, openedThreadChanges } from './workspace/thread-changes.ts'
import { closedPanel } from './workspace/worker-panel.ts'

type WorkspaceResult = AsyncResult.AsyncResult<Workspace, WorkspaceError>

type Queries = {
  readonly workspace: WorkspaceResult
  readonly thread: AsyncResult.AsyncResult<ThreadDetail, WorkspaceError>
}

const openedThread = (queries: Queries, id: ThreadId | null) => ({
  threadChanges: (changes: AppModel['threadChanges']) => openedThreadChanges(changes, id),
  selected: id,
  hoveredThread: null,
  previousThread: shownThread(queries.thread),
  archiveRecovery: null,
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

const shownSidebarOrder = (
  workspace: Workspace,
  thread: Queries['thread'],
  model: AppModel,
  selected: ThreadId | null,
) => sidebarOrder(liveSidebar(workspace, thread, selected, model.threadChanges), model)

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
) => {
  if (
    !AsyncResult.isSuccess(workspace) ||
    model.settings !== null ||
    shownThreadId(workspace, model, initial) !== id
  ) {
    return undefined
  }

  const archived = workspace.value.threads.find((entry) => entry.id === id)

  return (
    archived && {
      project: archived.project,
      next: successor(workspace.value, thread, model, id),
    }
  )
}

export const archiveRecovery = (
  { queries, model, props }: Parameters<typeof pickedThread>[0],
  id: ThreadId,
  kind: 'Advance' | 'InPlace',
): AppModel['archiveRecovery'] =>
  kind === 'InPlace' && (model.settings !== null || model.archiveRecovery?.advanced === true)
    ? model.archiveRecovery
    : {
        id,
        advanced: kind === 'Advance',
        destination: shownThreadId(queries.workspace, model, props.selected),
      }

export const recoveredArchive = AppDef.update('FailedArchiveChange', ($, { id }) => {
  const recovery = $.model.archiveRecovery

  if (recovery?.id !== id) {
    return $.model
  }

  if (
    $.model.settings !== null ||
    deletingThread($.model.threadChanges, id) ||
    !threadListed($.queries.workspace, id) ||
    shownThreadId($.queries.workspace, $.model, $.props.selected) !== recovery.destination
  ) {
    return $.evolve({ archiveRecovery: null })
  }

  const opened = $.evolve(openedThread($.queries, id))

  if (!recovery.advanced) {
    return recovery.destination === id
      ? opened
      : opened.run(RememberThread.make({ id }).pipe(Command.asNoop))
  }

  return recovery.destination === null
    ? opened
    : opened.run(RememberThread.make({ id, replace: true }).pipe(Command.asNoop))
})

export const pickedThread = AppDef.update('PickedThread', ($, { id }) => {
  const { workspace } = $.queries

  if (
    deletingThread($.model.threadChanges, id) ||
    (AsyncResult.isSuccess(workspace) && id !== $.model.created && !threadListed(workspace, id))
  ) {
    return $.model
  }

  const shown =
    AsyncResult.isSuccess(workspace) && $.model.settings === null
      ? shownThreadId(workspace, $.model, $.props.selected)
      : null

  return $.evolve(openedThread($.queries, id)).run(
    RememberThread.make(shown === id ? { id, replace: true } : { id }).pipe(Command.asNoop),
  )
})

const restoredThread = (
  workspace: AsyncResult.AsyncResult<Workspace, WorkspaceError>,
  { created, threadChanges }: AppModel,
  id: ThreadId | null,
) =>
  !AsyncResult.isSuccess(workspace) ||
  (id !== null &&
    !deletingThread(threadChanges, id) &&
    (id === created || threadListed(workspace, id)))
    ? id
    : (defaultThread(workspace.value, threadChanges) ?? null)

const restoredThreadFromHistory = AppDef.update('RestoredThreadFromHistory', ($, { id }) =>
  $.evolve(openedThread($.queries, restoredThread($.queries.workspace, $.model, id))),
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
    : $.evolve(openedThread($.queries, id)).run(RememberThread.make({ id }).pipe(Command.asNoop))
})

export const threadNavigationUpdates = {
  HoveredThread: AppDef.update('HoveredThread', ($, { id }) => $.evolve({ hoveredThread: id })),
  ExpiredPreviousThread: AppDef.update('ExpiredPreviousThread', ($, { id }) =>
    $.model.previousThread === id ? $.evolve({ previousThread: null }) : $.model,
  ),
  PickedThread: pickedThread,
  RestoredThreadFromHistory: restoredThreadFromHistory,
  SteppedThread: steppedThread,
}
