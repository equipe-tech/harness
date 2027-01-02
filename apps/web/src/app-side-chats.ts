import type { AssistantCitation } from '@harness/contracts/assistant-citation'
import type { InputId, ThreadId } from '@harness/contracts/ids'
import { Component } from 'effect/ui'
import { HtmlCommand } from 'effect/ui/html'

import { sideParent } from './app-chat-thread.ts'
import { activeComposer } from './app-composer.ts'
import { AppDef } from './app-definition.ts'
import type { AppUpdate } from './app-definition.ts'
import { activeOutbox, retryOutbox } from './app-draft-outbox.ts'
import { listedThread, selectedId } from './app-queries.ts'
import { QuestionForm } from './app-question.ts'
import { changedDraft, submittedDraft } from './app-saved-drafts.ts'
import { openThread, pendingQuestion } from './app-sheet.ts'
import type { AppScope } from './app-sheet.ts'
import { requestedSideChat } from './app-side-chat-name.ts'
import { AppMessage } from './app-state.ts'
import { openedSideThread } from './app-thread-navigation.ts'
import { isUploading } from './workspace/attachment-draft.ts'
import { insertedChips } from './workspace/chip-text.ts'
import { citationChip, citedMessage } from './workspace/citation-chips.ts'
import { closedTrigger } from './workspace/composer-trigger.ts'
import { emptyMessage } from './workspace/message-draft.ts'
import { threadMention } from './workspace/reference-text.ts'
import { onScreenRoom } from './workspace/room-panel.ts'
import { hostsSideChats } from './workspace/side-chats.ts'
import { asksBeside, sideQuestion } from './workspace/side-command.ts'
import { editableSide, newSideStart } from './workspace/side-start.ts'
import type { SideStart } from './workspace/side-start.ts'
import { blankDraft, updateDraft } from './workspace/thread-draft.ts'
import {
  composerOwner,
  coversCoordinator,
  focusedSideChat,
  openedSideChat,
  openedSideChats,
  parentOwned,
} from './workspace/worker-panel.ts'
import { connectedWorkspace } from './workspace/workspace-connection.ts'

export const sideHost = ({ model, props, queries }: AppScope, parent: ThreadId) => {
  const { workspace, thread } = queries
  const detail = openThread(thread, parent)

  return detail !== undefined &&
    !thread.waiting &&
    connectedWorkspace(workspace) !== undefined &&
    selectedId(workspace, model, props.selected) === parent &&
    hostsSideChats(listedThread(workspace, parent) ?? detail, model.archives[parent])
    ? detail
    : undefined
}

export const askableDraft = ($: AppUpdate, id: ThreadId) => {
  const draft = $.model.drafts[id]

  return (
    draft !== undefined &&
    !draft.sending &&
    !isUploading(draft) &&
    $.model.settingsSaves[id]?.saving !== true &&
    sideHost($, id) !== undefined
  )
}

const openedDraft = (
  $: AppUpdate,
  { parent, id, citation }: { parent: ThreadId; id: ThreadId; citation?: AssistantCitation },
  side: SideStart,
) => {
  const message = citation
    ? citedMessage(emptyMessage, { start: 0, end: 0 }, citationChip(citation)).edited.value
    : emptyMessage

  return $.evolve({
    drafts: (drafts) => ({ ...drafts, [id]: { ...blankDraft, side, message } }),
    workerPanel: (panel) => openedSideChat(panel, { id, parent }),
    ...(citation && { unsavedDrafts: [...$.model.unsavedDrafts, id] }),
  })
}

const askedQuestion = (
  $: AppUpdate,
  { parent, id, asked }: { parent: ThreadId; id: ThreadId; asked: InputId },
  side: SideStart,
) => {
  const draft = $.model.drafts[parent]
  const detail = openThread($.queries.thread, parent)

  if (!draft || !detail || !askableDraft($, parent) || !asksBeside(detail, draft.message)) {
    return $.model
  }

  const { images, reply } = draft

  const cleared = {
    ...draft,
    message: emptyMessage,
    reply: null,
    images: [],
    uploadErrors: [],
    error: null,
    trigger: closedTrigger,
    recall: null,
  }

  return $.combine(
    ($) =>
      $.evolve({
        drafts: (drafts) => ({
          ...drafts,
          [parent]: cleared,
          [id]: { ...blankDraft, side, images, reply, message: sideQuestion(draft.message) },
        }),
        workerPanel: (panel) => openedSideChat(panel, { id, parent }),
      }),
    changedDraft($.model, parent),
    ($) => submittedDraft($, AppMessage.SubmittedDraft({ id, newInputId: asked })),
  )
}

const namedChat = AppDef.update('StartedSideChat', ($, { parent, id, citation, asked }) => {
  const host = sideHost($, parent)

  if (host === undefined || $.model.drafts[id] !== undefined) {
    return $.model
  }

  const side = newSideStart(host)

  return asked === undefined
    ? openedDraft($, { parent, id, ...(citation && { citation }) }, side)
    : askedQuestion($, { parent, id, asked }, side)
})

const startedSideChat = AppDef.update('StartedSideChat', ($) =>
  $.combine(($) => $.evolve({ sideChats: (state) => ({ ...state, opening: null }) }), namedChat),
)

const openedChat = AppDef.update('OpenedSideChat', ($, { id }) => {
  const parent = sideParent($, id)

  return parent === undefined
    ? $.model
    : $.evolve({ workerPanel: (panel) => openedSideChat(panel, { id, parent }) })
})

const focusComposer = (id: ThreadId) =>
  HtmlCommand.waitForPaint(() => AppMessage.RequestedComposerFocus({ id }))

export const focusThreadInput = ({ queries }: AppScope, id: ThreadId) => {
  const thread = openThread(queries.thread, id)

  return thread && pendingQuestion(thread)
    ? HtmlCommand.focus(QuestionForm, () => Component.noop)
    : focusComposer(id)
}

const switchToParent = ($: AppUpdate, id: ThreadId) => {
  const { workerPanel, overlaidPanel } = $.model
  const open = !coversCoordinator(workerPanel, overlaidPanel)
  const next = $.evolve({ workerPanel: { ...parentOwned(workerPanel), open } })

  return next.run(workerPanel.view === 'Room' ? focusThreadInput($, id) : focusComposer(id))
}

const switchedChat = AppDef.update('SwitchedChat', ($) => {
  const { workerPanel: panel } = $.model
  const { sideChat } = panel

  if (onScreenRoom($.model)) {
    if (composerOwner(panel) !== 'Room') {
      return $.evolve({ workerPanel: { ...panel, composer: 'Room', claimsFocus: true } })
    }

    const id = selectedId($.queries.workspace, $.model, $.props.selected)

    return id === undefined ? $.model : switchToParent($, id)
  }

  if (sideChat === null) {
    return $.model
  }

  return focusedSideChat(panel) === null
    ? $.evolve({ workerPanel: openedSideChat(panel, sideChat) })
    : switchToParent($, sideChat.parent)
})

const focusedChat = AppDef.update('FocusedChat', ($, { composer }) => {
  const panel = $.model.workerPanel

  return panel.composer === composer && !panel.claimsFocus
    ? $.model
    : $.evolve({ workerPanel: { ...panel, composer, claimsFocus: false } })
})

const addedChat = AppDef.update('AddedSideChat', ($, { id }) => {
  const row = listedThread($.queries.workspace, id)
  const parent = row?.coordinator
  const draft = parent === undefined ? undefined : ($.model.drafts[parent] ?? blankDraft)

  if (
    row === undefined ||
    parent === undefined ||
    draft === undefined ||
    draft.sending ||
    draft.message.mentions.some(({ target }) => target._tag === 'Thread' && target.thread === id)
  ) {
    return $.model
  }

  const end = draft.message.text.length
  const message = insertedChips(draft.message, { start: end, end }, [threadMention(row)]).value

  return $.combine(
    ($) =>
      $.evolve({
        drafts: (drafts) => ({
          ...drafts,
          [parent]: { ...draft, message, trigger: closedTrigger, recall: null },
        }),
      }),
    changedDraft($.model, parent),
  )
})

const resumedChat = AppDef.update('ResumedSideChat', ($, { id, inputId }) => {
  const draft = $.model.drafts[id]
  const input = draft?.submission?.input

  const outbox = activeOutbox($.model, id)

  if (
    !draft ||
    input?.inputId !== inputId ||
    !editableSide(draft) ||
    outbox?.disconnected !== true
  ) {
    return $.model
  }

  return activeComposer($, id)
    ? retryOutbox($, draft, input)
    : $.evolve({
        drafts: (drafts) => ({ ...drafts, [id]: { ...draft, outbox: 'Manual' as const } }),
      })
})

export const sideChatUpdates = {
  RequestedSideChat: requestedSideChat,
  StartedSideChat: startedSideChat,
  OpenedSideChat: openedChat,
  OpenedSideChats: AppDef.update('OpenedSideChats', ($) =>
    $.evolve({ workerPanel: openedSideChats }),
  ),
  FollowedSideChat: AppDef.update('FollowedSideChat', ($, { id }) => openedSideThread($, id, true)),
  FocusedChat: focusedChat,
  SwitchedChat: switchedChat,
  AddedSideChat: addedChat,
  ListedSideChat: AppDef.update('ListedSideChat', ($, { id }) =>
    $.combine(
      ($) =>
        $.evolve({
          drafts: (drafts) => updateDraft(drafts, id, (draft) => ({ ...draft, side: null })),
        }),
      changedDraft($.model, id),
    ),
  ),
  ResumedSideChat: resumedChat,
}
