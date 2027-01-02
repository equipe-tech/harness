import { AppDef } from './app-definition.ts'
import { changedDraft } from './app-saved-drafts.ts'
import { closedTrigger } from './workspace/composer-trigger.ts'
import { emptyMessage } from './workspace/message-draft.ts'

export const scheduledDraft = AppDef.update('ScheduledDraft', ($, { id, text }) => {
  const draft = $.model.drafts[id]

  if (draft?.message.text !== text) {
    return $.model
  }

  const cleared = { ...draft, message: emptyMessage, trigger: closedTrigger, recall: null }

  return $.combine(
    ($) => $.evolve({ drafts: (drafts) => ({ ...drafts, [id]: cleared }) }),
    changedDraft($.model, id),
  )
})
