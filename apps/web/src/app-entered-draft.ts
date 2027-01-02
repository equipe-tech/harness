import type { ThreadId } from '@harness/contracts/ids'
import { hasInputContent } from '@harness/contracts/workspace-rpc'

import { chatThread } from './app-chat-thread.ts'
import { clearedCompaction, requestedCompaction, typedCompaction } from './app-compaction.ts'
import { enteredDrawerRow, pickedMention, placedMention, ranCommand } from './app-composer.ts'
import { AppDef } from './app-definition.ts'
import type { AppUpdate } from './app-definition.ts'
import { changedDraft, submittedDraft } from './app-saved-drafts.ts'
import { openThread } from './app-sheet.ts'
import { namedSideChat } from './app-side-chat-name.ts'
import { askableDraft } from './app-side-chats.ts'
import { AppMessage } from './app-state.ts'
import { closedTrigger } from './workspace/composer-trigger.ts'
import { emptyMessage } from './workspace/message-draft.ts'
import { asksBeside, sideQuestion } from './workspace/side-command.ts'
import { blankDraft } from './workspace/thread-draft.ts'
import type { ThreadDraft } from './workspace/thread-draft.ts'
import { focusedSideChat } from './workspace/worker-panel.ts'

const savedMention = AppDef.update('PickedMention', ($, { id }) =>
  $.combine(pickedMention, changedDraft($.model, id)),
)

const savedEnteredMention = AppDef.update('PickedMention', ($, { id }) =>
  $.combine(placedMention, changedDraft($.model, id)),
)

const savedCommand = AppDef.update('RanCommand', ($, { id }) =>
  $.combine(ranCommand, changedDraft($.model, id)),
)

const sideDraft = ($: AppUpdate, id: ThreadId) => {
  const draft = $.model.drafts[id]
  const thread = openThread(chatThread($, id), id)

  return draft && thread && asksBeside(thread, draft.message) ? draft : undefined
}

const askedBeside = ($: AppUpdate, id: ThreadId, draft: ThreadDraft) => {
  if (!askableDraft($, id)) {
    return $.model
  }

  if (sideQuestion(draft.message).text.trim() !== '') {
    return $.combine(namedSideChat({ parent: id, asked: true }))
  }

  const cleared = { ...draft, message: emptyMessage, trigger: closedTrigger, recall: null }

  return $.combine(
    ($) => $.evolve({ drafts: (drafts) => ({ ...drafts, [id]: cleared }) }),
    changedDraft($.model, id),
    namedSideChat({ parent: id, asked: false }),
  )
}

const opensBeside = ({ model }: AppUpdate, id: ThreadId) => {
  const { workerPanel, sideChats, drafts } = model
  const { message, images } = drafts[id] ?? blankDraft

  return (
    !hasInputContent(message.text, images.length) &&
    (sideChats.opening === id ||
      (workerPanel.claimsFocus && focusedSideChat(workerPanel)?.parent === id))
  )
}

const submitted = AppDef.update('SubmittedDraft', ($, message) => {
  if (opensBeside($, message.id)) {
    return $.model
  }

  const { id } = message

  if (typedCompaction($, id)) {
    return $.combine(clearedCompaction(id), changedDraft($.model, id), ($) =>
      requestedCompaction($, AppMessage.RequestedCompaction({ id })),
    )
  }

  const draft = sideDraft($, id)

  return draft ? askedBeside($, id, draft) : submittedDraft($, message)
})

const enteredDraft = AppDef.update('EnteredDraft', ($, { id, newInputId, shown }) => {
  const entered = enteredDrawerRow($, id, shown)

  if (entered === undefined) {
    return submitted($, AppMessage.SubmittedDraft({ id, newInputId }))
  }

  if (entered === 'Wait') {
    return $.model
  }

  return entered._tag === 'RanCommand'
    ? savedCommand($, entered)
    : entered._tag === 'PickedMention'
      ? savedEnteredMention($, entered)
      : $.model
})

export const enteredDraftUpdates = {
  PickedMention: savedMention,
  RanCommand: savedCommand,
  EnteredDraft: enteredDraft,
  SubmittedDraft: submitted,
}
