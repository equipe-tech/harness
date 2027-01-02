import type { InputId, ThreadId } from '@harness/contracts/ids'
import type { ChangeQueuedMessage } from '@harness/contracts/message-queue'
import { Equal, Record, Stream } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Subscription } from 'effect/ui'

import { chatThread } from './app-chat-thread.ts'
import { activeComposer } from './app-composer.ts'
import { AppDef } from './app-definition.ts'
import type { AppUpdate } from './app-definition.ts'
import { changedDraft } from './app-saved-drafts.ts'
import { openThread } from './app-sheet.ts'
import type { ThreadResult } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { attachmentIds } from './workspace/attachment-draft.ts'
import { FocusComposer } from './workspace/composer-field.ts'
import { submittedMentions } from './workspace/image-chips.ts'
import { ChangeQueue, LoadQueuedImages } from './workspace/queue-commands.ts'
import {
  editBlock,
  exitedDraft,
  exitNotices,
  openedEdit,
  resolveEditExit,
  resultNotice,
  withQueueNotice,
} from './workspace/queue-edit.ts'
import type { MessageQueues, QueueEdit } from './workspace/queue-edit.ts'
import { queuedMessage, queuesInput } from './workspace/queued-messages.ts'
import type { QueuedMessage } from './workspace/queued-messages.ts'
import { blankDraft, draftBlocked } from './workspace/thread-draft.ts'
import type { ThreadDraft } from './workspace/thread-draft.ts'
import { isSideChat } from './workspace/thread-summary.ts'
import { workersOf } from './workspace/worker-panel.ts'

const draftOf = ({ drafts }: AppModel, id: ThreadId) => drafts[id] ?? blankDraft

const withNotice = ($: AppUpdate, id: ThreadId, text: string | undefined, draft: ThreadDraft) => ({
  notices: withQueueNotice($.model.queues.notices, id, text, draft.message),
})

const liveThread = ($: AppUpdate, id: ThreadId) => {
  const thread = chatThread($, id)

  return thread.waiting || !activeComposer($, id) ? undefined : openThread(thread, id)
}

const requestedChange = AppDef.update('RequestedQueueChange', ($, { _tag, ...request }) => {
  const { id, item } = request
  const { queues } = $.model
  const thread = liveThread($, id)

  if (!thread || queues.busy[id] || !queuedMessage(thread, item)) {
    return $.model
  }

  const settled = (result: typeof AppMessage.cases.SettledQueueChange.Type.result) =>
    AppMessage.SettledQueueChange({ id, result })

  return $.evolve({
    queues: {
      ...queues,
      ...withNotice($, id, undefined, blankDraft),
      busy: { ...queues.busy, [id]: item },
    },
  }).run(
    ChangeQueue.make(request).pipe(
      Command.match({ onSuccess: settled, onFailure: ({ reason }) => settled(reason) }),
    ),
  )
})

const settledChange = AppDef.update('SettledQueueChange', ($, { id, result }) =>
  $.evolve({
    queues: (queues) => ({
      ...queues,
      ...withNotice($, id, resultNotice(result), draftOf($.model, id)),
      busy: Record.remove(queues.busy, id),
    }),
  }),
)

const loadedEdit = AppDef.update('LoadedQueueEdit', ($, { id, item, version, images }) => {
  const { queues } = $.model
  const thread = openThread(chatThread($, id), id)
  const entry = thread && queuedMessage(thread, item)
  const held = draftOf($.model, id)
  const released = { ...queues, busy: Record.remove(queues.busy, id) }

  if (
    !thread ||
    entry?.queue.version !== version ||
    editBlock(held, thread.pendingQuestion !== undefined, queues.edits[id] !== undefined)
  ) {
    const text = resultNotice(entry ? 'Busy' : 'Gone')

    return $.evolve({ queues: { ...released, ...withNotice($, id, text, held) } })
  }

  const { workspace } = $.queries
  const workers = AsyncResult.isSuccess(workspace) ? workersOf(workspace.value, thread) : []
  const { edit, draft } = openedEdit(entry, images, workers, held)

  const opened = $.evolve({
    drafts: (drafts) => ({ ...drafts, [id]: draft }),
    queues: { ...released, edits: { ...queues.edits, [id]: edit } },
  })

  return isSideChat(thread) ? opened : opened.run(FocusComposer.make())
})

const requestedEdit = AppDef.update('RequestedQueueEdit', ($, { id, item }) => {
  const { queues } = $.model
  const thread = liveThread($, id)
  const entry = thread && queuedMessage(thread, item)

  const blocked = editBlock(
    draftOf($.model, id),
    thread?.pendingQuestion !== undefined,
    queues.edits[id] !== undefined,
  )

  if (!entry || blocked !== undefined || queues.busy[id]) {
    return $.model
  }

  const { version } = entry.queue
  const { attachments = [] } = entry

  if (attachments.length === 0) {
    return loadedEdit($, AppMessage.LoadedQueueEdit({ id, item, version, images: [] }))
  }

  return $.evolve({ queues: { ...queues, busy: { ...queues.busy, [id]: item } } }).run(
    LoadQueuedImages.make({ id, attachments }).pipe(
      Command.match({
        onSuccess: (images) => AppMessage.LoadedQueueEdit({ id, item, version, images }),
        onFailure: ({ reason }) => AppMessage.SettledQueueChange({ id, result: reason }),
      }),
    ),
  )
})

const closedEdit = (
  $: AppUpdate,
  id: ThreadId,
  next: ThreadDraft,
  notices: MessageQueues['notices'],
) =>
  $.combine(
    ($) =>
      $.evolve({
        drafts: (drafts) => ({ ...drafts, [id]: next }),
        queues: (queues) => ({ ...queues, notices, edits: Record.remove(queues.edits, id) }),
      }),
    changedDraft($.model, id),
  )

const exitedEdit = ($: AppUpdate, id: ThreadId, edit: QueueEdit) => {
  const draft = draftOf($.model, id)
  const exit = resolveEditExit(edit, draft)
  const next = exitedDraft(edit, draft, exit)

  return closedEdit($, id, next, withNotice($, id, exitNotices[exit], next).notices)
}

const editChange = (
  draft: ThreadDraft,
  version: NonNullable<QueueEdit['version']>,
  send: boolean,
): ChangeQueuedMessage['change'] => {
  const mentions = submittedMentions(draft)

  return {
    _tag: 'Edit',
    version,
    text: draft.message.text,
    ...(draft.images.length > 0 && { attachmentIds: attachmentIds(draft) }),
    ...(mentions.length > 0 && { mentions }),
    ...(send && { send: true }),
  }
}

const nextSave = (
  id: ThreadId,
  { item, version, save }: QueueEdit,
  draft: ThreadDraft,
  entry: QueuedMessage,
  request: { readonly inputId: InputId; readonly send: boolean },
): ChangeQueuedMessage => {
  const change = editChange(draft, version ?? entry.queue.version, request.send)

  return save && Equal.equals(save.change, change)
    ? save
    : { id, item, inputId: request.inputId, change }
}

export const savedQueueEdit = AppDef.update(
  'SubmittedDraft',
  ($, { id, newInputId, alternate }) => {
    const { queues, preferences } = $.model
    const edit = queues.edits[id]
    const draft = draftOf($.model, id)
    const thread = liveThread($, id)
    const entry = edit && thread && queuedMessage(thread, edit.item)

    if (!edit || !entry || draftBlocked(draft, false)) {
      return $.model
    }

    const send = alternate === true && preferences.followUp === 'Queue' && queuesInput(thread)
    const save = nextSave(id, edit, draft, entry, { inputId: newInputId, send })

    const settled = (result: typeof AppMessage.cases.SettledQueueEdit.Type.result) =>
      AppMessage.SettledQueueEdit({ id, inputId: save.inputId, result })

    return $.evolve({
      drafts: (drafts) => ({ ...drafts, [id]: { ...draft, sending: true, error: null } }),
      queues: {
        ...queues,
        ...withNotice($, id, undefined, draft),
        edits: { ...queues.edits, [id]: { ...edit, save } },
      },
    }).run(
      ChangeQueue.make(save).pipe(
        Command.match({ onSuccess: settled, onFailure: ({ reason }) => settled(reason) }),
      ),
    )
  },
)

const settledEdit = AppDef.update('SettledQueueEdit', ($, { id, inputId, result }) => {
  const { queues } = $.model
  const edit = queues.edits[id]

  if (edit?.save?.inputId !== inputId) {
    return $.model
  }

  if (result === 'Changed') {
    return closedEdit($, id, edit.held, queues.notices)
  }

  if (result === 'Gone') {
    return exitedEdit($, id, edit)
  }

  const draft = { ...draftOf($.model, id), sending: false }
  const retried = result === 'Edited' ? { ...edit, version: null, save: null } : edit

  return $.evolve({
    drafts: (drafts) => ({ ...drafts, [id]: draft }),
    queues: {
      ...queues,
      ...withNotice($, id, resultNotice(result), draft),
      edits: { ...queues.edits, [id]: retried },
    },
  })
})

export const messageQueueUpdates = {
  RequestedQueueChange: requestedChange,
  SettledQueueChange: settledChange,
  RequestedQueueEdit: requestedEdit,
  LoadedQueueEdit: loadedEdit,
  SettledQueueEdit: settledEdit,
  CancelledQueueEdit: AppDef.update('CancelledQueueEdit', ($, { id }) => {
    const edit = $.model.queues.edits[id]

    return !edit || draftOf($.model, id).sending
      ? $.model
      : closedEdit($, id, edit.held, Record.remove($.model.queues.notices, id))
  }),
  LeftQueue: AppDef.update('LeftQueue', ($, { id, item }) => {
    const edit = $.model.queues.edits[id]

    return edit?.item === item && !draftOf($.model, id).sending ? exitedEdit($, id, edit) : $.model
  }),
  ToggledQueue: AppDef.update('ToggledQueue', ($, { id }) =>
    $.evolve({
      queues: (queues) => ({
        ...queues,
        expanded: queues.expanded.includes(id)
          ? queues.expanded.filter((thread) => thread !== id)
          : [...queues.expanded, id],
      }),
    }),
  ),
}

export const queueExitSubscription = (model: AppModel, thread: ThreadResult) => {
  if (!AsyncResult.isSuccess(thread) || thread.waiting || thread.value.incomplete) {
    return false
  }

  const { id } = thread.value
  const edit = model.queues.edits[id]

  return (
    edit !== undefined &&
    !draftOf(model, id).sending &&
    queuedMessage(thread.value, edit.item) === undefined &&
    Subscription.make(
      `left-queue-${id}-${edit.item}`,
      Stream.make(AppMessage.LeftQueue({ id, item: edit.item })),
    )
  )
}
