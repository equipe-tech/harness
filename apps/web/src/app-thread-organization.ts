import type { ThreadId } from '@harness/contracts/ids'
import { threadReference } from '@harness/contracts/mention'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component } from 'effect/ui'

import { AppDef } from './app-definition.ts'
import { liveSidebar, selectedId, startingThread } from './app-queries.ts'
import { AppMessage } from './app-state.ts'
import { editedRename, renamedTo, startedRename } from './workspace/inline-rename.ts'
import { startedThreadChange } from './workspace/thread-changes.ts'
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

const changedThreadMenu = AppDef.update('ChangedThreadMenu', ($, { id, open }) => {
  if (!open || startingThread($.queries, id)) {
    return $.evolve({ threadMenu: (menu) => (menu?.id === id ? null : menu) })
  }

  const opening = $.model.threadMenuOpenings + 1

  return $.evolve({
    threadMenu: { id, opening, location: null },
    threadMenuOpenings: opening,
    threadActionFailure: null,
  }).run(
    GetThreadLocation.make({ id }).pipe(
      Command.match({
        onSuccess: (location) => AppMessage.LoadedThreadLocation({ id, opening, location }),
        onFailure: () => Component.noop,
      }),
    ),
  )
})

const loadedThreadLocation = AppDef.update('LoadedThreadLocation', ($, { id, opening, location }) =>
  $.evolve({
    threadMenu: (menu) =>
      menu?.id === id && menu.opening === opening ? { ...menu, location } : menu,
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

const copyLocation = ($: Update, id: ThreadId, action: 'CopyPath' | 'CopyBranch') => {
  const location = $.model.threadMenu?.id === id ? $.model.threadMenu.location : null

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

const organize = (
  $: Update,
  id: ThreadId,
  edit: Exclude<ThreadChange['edit'], { _tag: 'Delete' | 'Rename' }>,
) => {
  const change = startedThreadChange($.model, id, edit)
  const result = changeResult(change.threadChangeSequence)

  const command =
    edit._tag === 'MarkUnread'
      ? MarkThreadUnread.make({ id }).pipe(Command.match(result))
      : PinThread.make({ id, pinned: edit._tag === 'Pin' }).pipe(Command.match(result))

  return $.evolve({ ...change, ...closed }).run(command)
}

const savedPin = ({ queries: { workspace } }: Update, id: ThreadId) =>
  AsyncResult.isSuccess(workspace)
    ? (workspace.value.threads.find((entry) => entry.id === id)?.pinnedAt ?? null)
    : null

const pickedThreadAction = AppDef.update('PickedThreadAction', ($, { id, action }) => {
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
      return copyLocation($, id, action)
    case 'Reveal':
      return $.evolve(closed).run(
        RevealThreadFolder.make({ id }).pipe(Command.match(reported(id, action))),
      )
    case 'Pin':
      return organize($, id, { _tag: action })
    case 'Unpin':
      return organize($, id, { _tag: action, previous: savedPin($, id) })
    case 'MarkUnread':
      return organize($, id, { _tag: action, activity: row.lastActivityAt })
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
