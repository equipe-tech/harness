import type { ThreadId } from '@harness/contracts/ids'
import { threadReference } from '@harness/contracts/mention'
import type {
  ThreadLocation,
  ThreadSummary,
  WorkspaceError,
} from '@harness/contracts/workspace-rpc'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component } from 'effect/ui'

import { AppDef } from './app-definition.ts'
import { liveSidebar, selectedId, startingThread } from './app-queries.ts'
import { AppMessage } from './app-state.ts'
import { editedRename, renamedTo, startedRename } from './workspace/inline-rename.ts'
import { startedThreadChange, unreadTarget } from './workspace/thread-changes.ts'
import type { ThreadChange } from './workspace/thread-changes.ts'
import {
  CopyText,
  GetThreadLocation,
  MarkThreadUnread,
  PinThread,
  RenameThread,
  RevealThreadFolder,
} from './workspace/thread-organization.ts'
import type { ThreadAction } from './workspace/thread-organization.ts'
import { canMarkUnread } from './workspace/thread-summary.ts'

export const loadThreadLocation = (id: ThreadId, opening: number) =>
  GetThreadLocation.make({ id }).pipe(
    Command.match({
      onSuccess: (location) => AppMessage.LoadedThreadLocation({ id, opening, location }),
      onFailure: () => Component.noop,
    }),
  )

const changedThreadMenu = AppDef.update('ChangedThreadMenu', ($, { id, open, context }) => {
  if (!open || startingThread($.queries, id)) {
    return $.evolve({ threadMenu: (menu) => (menu?.id === id ? null : menu) })
  }

  const opening = $.model.threadMenuOpenings + 1

  return $.evolve({
    threadMenu: { id, context, opening, location: null },
    threadMenuOpenings: opening,
    threadActionFailure: null,
  }).run(loadThreadLocation(id, opening))
})

const changedThreadSubmenu = AppDef.update('ChangedThreadSubmenu', ($, { id, submenu, open }) =>
  $.evolve({
    threadMenu: (menu) => {
      if (menu?.id !== id || (!open && menu.submenu !== submenu)) {
        return menu
      }

      const { submenu: _, ...closed } = menu

      return open ? { ...closed, submenu } : closed
    },
  }),
)

const loadedThreadLocation = AppDef.update('LoadedThreadLocation', ($, { id, opening, location }) =>
  $.evolve({
    threadMenu: (menu) =>
      menu?.id === id && menu.opening === opening ? { ...menu, location } : menu,
    palette: (palette) =>
      palette?.opening === opening ? { ...palette, location: { id, place: location } } : palette,
  }),
)

type Update = Parameters<typeof loadedThreadLocation>[0]

const sidebarThread = ($: Update, id: string) => {
  const { workspace, thread } = $.queries

  if (!AsyncResult.isSuccess(workspace) || workspace.value.preview) {
    return undefined
  }

  const selected = selectedId(workspace, $.model, $.props.selected) ?? null

  return liveSidebar(workspace.value, thread, selected, $.model.threadChanges).threads.find(
    (entry) => entry.id === id && !entry.starting && entry.coordinator === undefined,
  )
}

const reported = (id: ThreadId, action: ThreadAction) => ({
  onSuccess: () => Component.noop,
  onFailure: (error: WorkspaceError | 'Denied') =>
    AppMessage.FailedThreadAction({
      failure: { id, action, reason: error === 'Denied' ? null : error.reason },
    }),
})

const closed = { threadMenu: null, threadActionFailure: null }

const copyLocation = (
  $: Update,
  id: ThreadId,
  action: 'CopyPath' | 'CopyBranch',
  known: typeof ThreadLocation.Type | undefined,
) => {
  const menu = $.model.threadMenu
  const location = known ?? (menu?.id === id ? menu.location : null)

  if (location === null) {
    return $.evolve({ threadMenu: null, threadActionFailure: { id, action, reason: null } })
  }

  const text = action === 'CopyPath' ? location.path : location.branch

  return text === null
    ? $.evolve(closed)
    : $.evolve(closed).run(CopyText.make({ text }).pipe(Command.match(reported(id, action))))
}

const changeResult = (sequence: number) => ({
  onSuccess: () => AppMessage.SettledThreadChange({ sequence, error: null }),
  onFailure: ({ reason }: WorkspaceError) =>
    AppMessage.SettledThreadChange({ sequence, error: reason }),
})

const markUnread = ($: Update, row: ThreadSummary) => {
  if (!canMarkUnread(row)) {
    return $.evolve(closed)
  }

  const { id } = row
  const { workspace, thread } = $.queries
  const result = unreadTarget(row)
  const change = startedThreadChange($.model, id, { _tag: 'MarkUnread', result })
  const sequence = change.threadChangeSequence
  const selected = selectedId(workspace, $.model, $.props.selected)

  const detailSequence =
    AsyncResult.isSuccess(thread) && thread.value.id === id ? thread.value.sequence : null

  return $.evolve({
    ...closed,
    ...change,
    ...(selected === id && { heldUnread: { id, result, change: sequence, detailSequence } }),
  }).run(MarkThreadUnread.make({ id }).pipe(Command.match(changeResult(sequence))))
}

const changePin = (
  $: Update,
  id: ThreadId,
  edit: Extract<ThreadChange['edit'], { _tag: 'Pin' | 'Unpin' }>,
) => {
  const change = startedThreadChange($.model, id, edit)

  return $.evolve({ ...change, ...closed }).run(
    PinThread.make({ id, pinned: edit._tag === 'Pin' }).pipe(
      Command.match(changeResult(change.threadChangeSequence)),
    ),
  )
}

const savedPin = ({ queries: { workspace } }: Update, id: ThreadId) =>
  AsyncResult.isSuccess(workspace)
    ? (workspace.value.threads.find((entry) => entry.id === id)?.pinnedAt ?? null)
    : null

const pickedThreadAction = AppDef.update('PickedThreadAction', ($, { id, action, location }) => {
  const row = sidebarThread($, id)

  if (!row) {
    return $.evolve({ threadMenu: null })
  }

  switch (action) {
    case 'Rename':
      return $.evolve({ ...closed, threadRename: startedRename(id, row.title) })
    case 'CopyReference':
      return $.evolve(closed).run(
        CopyText.make({ text: threadReference(id) }).pipe(Command.match(reported(id, action))),
      )
    case 'CopyBranch':
    case 'CopyPath':
      return copyLocation($, id, action, location)
    case 'Reveal':
      return $.evolve(closed).run(
        RevealThreadFolder.make({ id }).pipe(Command.match(reported(id, action))),
      )
    case 'Pin':
      return changePin($, id, { _tag: action })
    case 'Unpin':
      return changePin($, id, { _tag: action, previous: savedPin($, id) })
    case 'MarkUnread':
      return markUnread($, row)
  }
})

const editedThreadTitle = AppDef.update('EditedThreadTitle', ($, { title }) =>
  $.evolve({ threadRename: (rename) => editedRename(rename, title) }),
)

const submittedThreadTitle = AppDef.update('SubmittedThreadTitle', ($) => {
  const rename = $.model.threadRename

  if (rename === null || rename.saving) {
    return $.model
  }

  const title = renamedTo(rename)

  if (title === null) {
    return $.evolve({ threadRename: null })
  }

  const row = sidebarThread($, rename.target)

  if (row === undefined) {
    return $.evolve({ threadRename: null })
  }

  const change = startedThreadChange($.model, row.id, {
    _tag: 'Rename',
    previous: row.title,
    title,
  })

  return $.evolve({ ...change, threadRename: null }).run(
    RenameThread.make({ id: row.id, title }).pipe(
      Command.match(changeResult(change.threadChangeSequence)),
    ),
  )
})

export const threadOrganizationUpdates = {
  ChangedThreadMenu: changedThreadMenu,
  ChangedThreadSubmenu: changedThreadSubmenu,
  LoadedThreadLocation: loadedThreadLocation,
  PickedThreadAction: pickedThreadAction,
  FailedThreadAction: AppDef.update('FailedThreadAction', ($, { failure }) =>
    $.evolve({ threadActionFailure: failure }),
  ),
  EditedThreadTitle: editedThreadTitle,
  SubmittedThreadTitle: submittedThreadTitle,
  CancelledThreadRename: AppDef.update('CancelledThreadRename', ($) =>
    $.model.threadRename?.saving === true ? $.model : $.evolve({ threadRename: null }),
  ),
}
