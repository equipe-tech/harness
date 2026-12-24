import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail, Workspace, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { AsyncResult } from 'effect/reactivity'
import { Command } from 'effect/ui'

import { AppDef } from './app-definition.ts'
import {
  defaultThread,
  listedThread,
  liveSidebar,
  selectedId,
  shownThread,
  threadListed,
} from './app-queries.ts'
import { isComposing } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { linkedThread } from './app-thread-links.ts'
import { coversThread } from './workspace/inbox.ts'
import { leftThread } from './workspace/pull-request-state.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import {
  adjacentThread,
  attentionQueue,
  attentionTarget,
  keepResult,
  sidebarLists,
  sidebarOrder,
  sidebarSelected,
} from './workspace/sidebar-order.ts'
import { deletingThread, openedThreadChanges } from './workspace/thread-changes.ts'
import { isArchived, isLifecycleHidden, isWorker } from './workspace/thread-summary.ts'
import { closedPanel } from './workspace/worker-panel.ts'

type WorkspaceResult = AsyncResult.AsyncResult<Workspace, WorkspaceError>

type Queries = {
  readonly workspace: WorkspaceResult
  readonly thread: AsyncResult.AsyncResult<ThreadDetail, WorkspaceError>
}

export const navigated = {
  arrival: null,
  manualNavigation: (current: number) => current + 1,
  creating: null,
  archiveRecovery: null,
}

export const openedChat = (queries: Queries, project: string | undefined, restart = false) => ({
  arrival: null,
  composing: true,
  inboxOpen: false,
  pendingAnswer: null,
  previousThread: shownThread(queries.thread),
  hoveredThread: null,
  archiveRecovery: null,
  keptResult: null,
  chatProject: project ?? null,
  chatGroup: null,
  chatStart: (start: number) => (project === undefined && !restart ? start : start + 1),
  panelOpen: false,
  search: null,
  workerPanel: closedPanel,
  settings: null,
  modelMenu: null,
  pullRequests: leftThread,
})

const openedThread = (queries: Queries, id: ThreadId | null) => ({
  arrival: null,
  heldUnread: null,
  inboxOpen: false,
  pendingAnswer: null,
  keptResult: (current: AppModel['keptResult']) =>
    keepResult(listedThread(queries.workspace, id), current, id),
  threadChanges: (changes: AppModel['threadChanges']) => openedThreadChanges(changes, id),
  selected: id,
  threadGeneration: (current: number) =>
    AsyncResult.isSuccess(queries.thread) ? current : current + 1,
  hoveredThread: null,
  previousThread: (previous: ThreadId | null) => {
    const current = shownThread(queries.thread)

    return current === id ? previous : current
  },
  archiveRecovery: null,
  panelOpen: false,
  composing: false,
  threadOptions: false,
  workerPanel: closedPanel,
  settings: null,
  modelMenu: null,
  pullRequests: leftThread,
})

export const shownThreadId = (
  workspace: WorkspaceResult,
  model: AppModel,
  initial: ThreadId | null,
) => {
  const selected = selectedId(workspace, model, initial) ?? null

  return isComposing(workspace, model.composing, selected) ? null : selected
}

export const shownSidebarOrder = (
  workspace: Workspace,
  model: AppModel,
  selected: ThreadId | null,
) =>
  sidebarOrder(workspace, {
    ...model,
    selected: sidebarSelected({ ...model, selected }, workspace.preview),
  })

const successor = (
  workspace: Workspace,
  thread: Queries['thread'],
  model: AppModel,
  id: ThreadId,
) => {
  const live = liveSidebar(workspace, thread, id, model.threadChanges)

  const order = shownSidebarOrder(live, model, id).filter(
    (entry) =>
      entry.id === id || (!isLifecycleHidden(entry) && model.archives[entry.id]?.sending !== true),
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
    coversThread(model) ||
    shownThreadId(workspace, model, initial) !== id
  ) {
    return undefined
  }

  const archived = workspace.value.threads.find((entry) => entry.id === id)

  return (
    archived && {
      navigation: model.manualNavigation,
      project: archived.project,
      next: successor(workspace.value, thread, model, id),
    }
  )
}

export const advancedThread = ($: Parameters<typeof pickedThread>[0], id: ThreadId) =>
  $.evolve(openedThread($.queries, id)).run(
    RememberThread.make({ id, replace: true }).pipe(Command.asNoop),
  )

export const settledAdvance = AppDef.update('ArchivedThread', ($, { id, advance }) => {
  const recovery = $.model.archiveRecovery

  if (recovery?.id !== id) {
    return $.model
  }

  const settled = $.evolve({ archiveRecovery: null })

  if (advance === null || advance.next === null) {
    return settled
  }

  if (AsyncResult.isSuccess($.queries.workspace)) {
    const thread = listedThread($.queries.workspace, advance.next)

    if (!thread || isWorker(thread) || isArchived(thread, $.model.archives[thread.id])) {
      return $.evolve(openedChat($.queries, advance.project)).run(
        RememberThread.make({ id, replace: true }).pipe(Command.asNoop),
      )
    }
  }

  return settled.run(RememberThread.make({ id: advance.next, commitFrom: id }).pipe(Command.asNoop))
})

export const archiveRecovery = (
  { queries, model, props }: Parameters<typeof pickedThread>[0],
  id: ThreadId,
  kind: 'Advance' | 'InPlace',
): AppModel['archiveRecovery'] =>
  kind === 'InPlace' && (coversThread(model) || model.archiveRecovery?.advanced === true)
    ? model.archiveRecovery
    : {
        id,
        advanced: kind === 'Advance',
        destination: shownThreadId(queries.workspace, model, props.selected),
      }

const reopenedThread = ({ queries, model }: Parameters<typeof pickedThread>[0], id: ThreadId) => ({
  ...openedThread(queries, id),
  ...(model.composing &&
    model.previousThread === id && {
      threadGeneration: model.threadGeneration,
      previousThread: model.previousThread,
    }),
})

export const recoveredArchive = AppDef.update('FailedArchiveChange', ($, { id }) => {
  const recovery = $.model.archiveRecovery

  if (recovery?.id !== id) {
    return $.model
  }

  if (
    coversThread($.model) ||
    deletingThread($.model.threadChanges, id) ||
    !threadListed($.queries.workspace, id) ||
    shownThreadId($.queries.workspace, $.model, $.props.selected) !== recovery.destination
  ) {
    return $.evolve({ archiveRecovery: null })
  }

  const opened = $.evolve(reopenedThread($, id))

  if (!recovery.advanced) {
    return recovery.destination === id
      ? opened
      : opened.run(RememberThread.make({ id }).pipe(Command.asNoop))
  }

  return recovery.destination === null
    ? opened
    : opened.run(RememberThread.make({ id, replace: true }).pipe(Command.asNoop))
})

const selectableThread = (workspace: WorkspaceResult, model: AppModel, id: ThreadId) =>
  !deletingThread(model.threadChanges, id) &&
  (!AsyncResult.isSuccess(workspace) || id === model.created || threadListed(workspace, id))

export const pickedThread = AppDef.update('PickedThread', ($, { id, from }) => {
  const { workspace } = $.queries

  if (!selectableThread(workspace, $.model, id)) {
    return $.model
  }

  const shown =
    AsyncResult.isSuccess(workspace) && !coversThread($.model)
      ? shownThreadId(workspace, $.model, $.props.selected)
      : null

  if (
    from !== undefined &&
    (shown !== from || linkedThread(workspace, $.model, from, id)?.archived !== false)
  ) {
    return $.model
  }

  return $.evolve({ ...openedThread($.queries, id), ...navigated }).run(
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
  $.evolve({
    ...openedThread($.queries, restoredThread($.queries.workspace, $.model, id)),
    ...navigated,
  }),
)

const steppedThread = AppDef.update('SteppedThread', ($, { step }) => {
  const { workspace, thread } = $.queries

  if (!AsyncResult.isSuccess(workspace)) {
    return $.model
  }

  const selected = selectedId(workspace, $.model, $.props.selected) ?? null
  const live = liveSidebar(workspace.value, thread, selected, $.model.threadChanges)

  const id = adjacentThread(
    shownSidebarOrder(live, $.model, selected),
    sidebarSelected({ ...$.model, selected }, live.preview),
    step,
  )

  return id === undefined
    ? $.model
    : $.evolve({ ...openedThread($.queries, id), ...navigated }).run(
        RememberThread.make({ id }).pipe(Command.asNoop),
      )
})

export const pickedInboxThread = AppDef.update('PickedInboxThread', ($, { id }) =>
  $.combine(
    ($) => pickedThread($, AppMessage.PickedThread({ id })),
    ($) => $.evolve({ view: 'Inbox', search: null, selection: null }),
  ),
)

const steppedAttention = AppDef.update('SteppedAttention', ($, { step }) => {
  const { workspace, thread } = $.queries

  if (!AsyncResult.isSuccess(workspace)) {
    return $.model
  }

  const selected = shownThreadId(workspace, $.model, $.props.selected)
  const sidebar = liveSidebar(workspace.value, thread, selected, $.model.threadChanges)
  const { live } = sidebarLists(sidebar, $.model.archives)

  const id = attentionTarget(
    attentionQueue(live, step === 'Unread' ? null : $.model.keptResult),
    coversThread($.model) ? null : selected,
    step,
  )

  if (id === undefined) {
    return $.model
  }

  return $.model.inboxOpen
    ? pickedInboxThread($, AppMessage.PickedInboxThread({ id }))
    : pickedThread($, AppMessage.PickedThread({ id }))
})

export const threadNavigationUpdates = {
  SteppedAttention: steppedAttention,
  HoveredThread: AppDef.update('HoveredThread', ($, { id }) => $.evolve({ hoveredThread: id })),
  ExpiredPreviousThread: AppDef.update('ExpiredPreviousThread', ($, { id }) =>
    $.model.previousThread === id ? $.evolve({ previousThread: null }) : $.model,
  ),
  PickedThread: pickedThread,
  RestoredThreadFromHistory: restoredThreadFromHistory,
  SteppedThread: steppedThread,
}
