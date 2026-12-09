import type { ThreadId } from '@harness/contracts/ids'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component } from 'effect/ui'

import { AppDef } from './app-definition.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import {
  editedRename,
  failedRename,
  renamedTo,
  settledRename,
  startedRename,
} from './workspace/inline-rename.ts'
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
  if (!open) {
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

const threadTitle = ($: Update, id: ThreadId) => {
  const { workspace } = $.queries

  return AsyncResult.isSuccess(workspace)
    ? workspace.value.threads.find((thread) => thread.id === id)?.title
    : undefined
}

const reported = (id: ThreadId, action: ThreadAction) => ({
  onSuccess: () => Component.noop,
  onFailure: (error: WorkspaceError | 'Denied') =>
    AppMessage.FailedThreadAction({
      failure: { id, action, reason: error === 'Denied' ? null : error.reason },
    }),
})

const copied = (id: ThreadId, action: ThreadAction, text: string | null) =>
  text === null ? [] : [CopyText.make({ text }).pipe(Command.match(reported(id, action)))]

const serverCommands = (id: ThreadId, action: ThreadAction) => {
  const report = reported(id, action)

  switch (action) {
    case 'MarkUnread':
      return [MarkThreadUnread.make({ id }).pipe(Command.match(report))]
    case 'Pin':
    case 'Unpin':
      return [PinThread.make({ id, pinned: action === 'Pin' }).pipe(Command.match(report))]
    case 'Reveal':
      return [RevealThreadFolder.make({ id }).pipe(Command.match(report))]
    default:
      return []
  }
}

const menuLocation = (model: AppModel, id: ThreadId) =>
  model.threadMenu?.id === id ? model.threadMenu.location : null

const actionCommands = (model: AppModel, id: ThreadId, action: ThreadAction) => {
  const location = menuLocation(model, id)

  switch (action) {
    case 'CopyPath':
      return location === null ? [] : copied(id, action, location.path)
    case 'CopyBranch':
      return location === null ? [] : copied(id, action, location.branch)
    default:
      return serverCommands(id, action)
  }
}

const unloadedCopy = (model: AppModel, id: ThreadId, action: ThreadAction) =>
  (action === 'CopyPath' || action === 'CopyBranch') && menuLocation(model, id) === null
    ? { id, action, reason: null }
    : null

const pickedThreadAction = AppDef.update('PickedThreadAction', ($, { id, action }) => {
  const commands = actionCommands($.model, id, action)
  const title = action === 'Rename' ? threadTitle($, id) : undefined

  return $.evolve({
    threadMenu: null,
    threadActionFailure: unloadedCopy($.model, id, action),
    ...(title !== undefined && { threadRename: startedRename(id, title) }),
  }).run(...commands)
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

  const thread = $.queries.workspace

  const id = AsyncResult.isSuccess(thread)
    ? thread.value.threads.find((entry) => entry.id === rename.target)?.id
    : undefined

  if (id === undefined) {
    return $.evolve({ threadRename: null })
  }

  return $.evolve({ threadRename: { ...rename, saving: true, error: null } }).run(
    RenameThread.make({ id, title }).pipe(
      Command.match({
        onSuccess: () => AppMessage.RenamedThread({ id }),
        onFailure: ({ reason }) => AppMessage.FailedThreadRename({ id, reason }),
      }),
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
  RenamedThread: AppDef.update('RenamedThread', ($, { id }) =>
    $.evolve({ threadRename: (rename) => settledRename(rename, id) }),
  ),
  FailedThreadRename: AppDef.update('FailedThreadRename', ($, { id, reason }) =>
    $.evolve({ threadRename: (rename) => failedRename(rename, id, reason) }),
  ),
  CancelledThreadRename: AppDef.update('CancelledThreadRename', ($) =>
    $.model.threadRename?.saving === true ? $.model : $.evolve({ threadRename: null }),
  ),
}
