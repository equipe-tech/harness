import type { ThreadId } from '@harness/contracts/ids'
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

  return $.evolve({ threadMenu: { id, location: null } }).run(
    GetThreadLocation.make({ id }).pipe(
      Command.match({
        onSuccess: (location) => AppMessage.LoadedThreadLocation({ id, location }),
        onFailure: () => Component.noop,
      }),
    ),
  )
})

const loadedThreadLocation = AppDef.update('LoadedThreadLocation', ($, { id, location }) =>
  $.evolve({ threadMenu: (menu) => (menu?.id === id ? { id, location } : menu) }),
)

type Update = Parameters<typeof loadedThreadLocation>[0]

const threadTitle = ($: Update, id: ThreadId) => {
  const { workspace } = $.queries

  return AsyncResult.isSuccess(workspace)
    ? workspace.value.threads.find((thread) => thread.id === id)?.title
    : undefined
}

const silent = { onSuccess: () => Component.noop, onFailure: () => Component.noop }

const copied = (text: string | null | undefined) =>
  text === null || text === undefined ? [] : [CopyText.make({ text }).pipe(Command.asNoop)]

const serverCommands = (id: ThreadId, action: ThreadAction) => {
  switch (action) {
    case 'MarkUnread':
      return [MarkThreadUnread.make({ id }).pipe(Command.match(silent))]
    case 'Pin':
    case 'Unpin':
      return [PinThread.make({ id, pinned: action === 'Pin' }).pipe(Command.match(silent))]
    case 'Reveal':
      return [RevealThreadFolder.make({ id }).pipe(Command.match(silent))]
    default:
      return []
  }
}

const actionCommands = (model: AppModel, id: ThreadId, action: ThreadAction) => {
  const location = model.threadMenu?.id === id ? model.threadMenu.location : null

  switch (action) {
    case 'CopyPath':
      return copied(location?.path)
    case 'CopyBranch':
      return copied(location?.branch)
    default:
      return serverCommands(id, action)
  }
}

const pickedThreadAction = AppDef.update('PickedThreadAction', ($, { id, action }) => {
  const commands = actionCommands($.model, id, action)
  const title = action === 'Rename' ? threadTitle($, id) : undefined

  return $.evolve({
    threadMenu: null,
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
