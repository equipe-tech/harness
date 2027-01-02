import type { ThreadId } from '@harness/contracts/ids'
import { Struct } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command } from 'effect/ui'
import { HtmlCommand } from 'effect/ui/html'

import { chatThread } from './app-chat-thread.ts'
import { AppDef } from './app-definition.ts'
import type { AppUpdate } from './app-definition.ts'
import { editControl } from './app-edit-control.ts'
import { composerThread } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { editTarget } from './workspace/draft-edit.ts'
import { LoadSentImages } from './workspace/message-edit.ts'
import type { MessageEdit } from './workspace/message-edit.ts'
import { sentMessage } from './workspace/prompt-history.ts'
import { blankDraft } from './workspace/thread-draft.ts'
import type { ThreadDraft } from './workspace/thread-draft.ts'
import { workersOf } from './workspace/worker-panel.ts'

const editableThread = ($: AppUpdate, id: ThreadId) => {
  const { workspace } = $.queries
  const state = { ...$.model, selected: id, composing: false }
  const thread = composerThread(workspace, chatThread($, id), state)

  return thread && editControl(thread, $.model, workspace) === 'Ready' ? thread : undefined
}

const closed = ($: AppUpdate) => $.evolve({ messageEdit: null })

const restored = (
  $: AppUpdate,
  { thread: id, replaces }: MessageEdit,
  images: ThreadDraft['images'],
) => {
  const thread = editableThread($, id)
  const target = thread && editTarget(thread.timeline, replaces.inputId)

  if (!thread || !target) {
    return closed($)
  }

  const { workspace } = $.queries
  const draft = $.model.drafts[id] ?? blankDraft
  const workers = AsyncResult.isSuccess(workspace) ? workersOf(workspace.value, thread) : []

  const editing: ThreadDraft = {
    ...blankDraft,
    ...Struct.pick(draft, ['side', 'continuedStop']),
    message: sentMessage(target.entry, workers, images),
    images,
    edit: { replaces, aside: Struct.pick(draft, ['message', 'images', 'uploadErrors']) },
  }

  return $.evolve({
    messageEdit: null,
    drafts: (drafts) => ({ ...drafts, [id]: editing }),
  }).run(HtmlCommand.waitForPaint(() => AppMessage.RequestedComposerFocus({ id })))
}

const asked = (
  { messageEdit }: AppModel,
  { thread, inputId }: typeof AppMessage.cases.FailedEdit.Type,
) =>
  messageEdit?.status === 'Loading' &&
  messageEdit.thread === thread &&
  messageEdit.replaces.inputId === inputId
    ? messageEdit
    : undefined

export const messageEditUpdates = {
  RequestedEdit: AppDef.update('RequestedEdit', ($, { thread: id, inputId }) => {
    const thread = editableThread($, id)
    const target = thread && editTarget(thread.timeline, inputId)

    return target
      ? $.evolve({
          messageEdit: { thread: id, replaces: target.replaces, status: 'Asking' as const },
        })
      : $.model
  }),
  ClosedEdit: AppDef.update('ClosedEdit', ($) => closed($)),
  ConfirmedEdit: AppDef.update('ConfirmedEdit', ($) => {
    const edit = $.model.messageEdit

    if (edit === null || edit.status === 'Loading') {
      return $.model
    }

    const { thread: id, replaces } = edit
    const { inputId } = replaces
    const thread = editableThread($, id)
    const attachments = (thread && editTarget(thread.timeline, inputId))?.entry.attachments ?? []

    if (attachments.length === 0) {
      return restored($, edit, [])
    }

    return $.evolve({ messageEdit: { ...edit, status: 'Loading' as const } }).run(
      LoadSentImages.make({ id, attachments }).pipe(
        Command.match({
          onSuccess: (images) => AppMessage.RestoredEdit({ thread: id, inputId, images }),
          onFailure: () => AppMessage.FailedEdit({ thread: id, inputId }),
        }),
      ),
    )
  }),
  RestoredEdit: AppDef.update('RestoredEdit', ($, event) => {
    const edit = asked($.model, AppMessage.FailedEdit(event))

    return edit ? restored($, edit, event.images) : $.model
  }),
  FailedEdit: AppDef.update('FailedEdit', ($, event) => {
    const edit = asked($.model, event)

    return edit ? $.evolve({ messageEdit: { ...edit, status: 'Failed' as const } }) : $.model
  }),
  CancelledEdit: AppDef.update('CancelledEdit', ($, { thread: id }) => {
    const draft = $.model.drafts[id]

    return !draft?.edit || draft.sending
      ? $.model
      : $.evolve({
          drafts: (drafts) => ({
            ...drafts,
            [id]: {
              ...blankDraft,
              ...Struct.pick(draft, ['side', 'continuedStop']),
              ...draft.edit?.aside,
            },
          }),
        }).run(HtmlCommand.waitForPaint(() => AppMessage.RequestedComposerFocus({ id })))
  }),
}
