import { startedChat } from './app-composer.ts'
import { AppDef } from './app-definition.ts'
import { savedDraftUpdates } from './app-saved-drafts.ts'
import { AppMessage } from './app-state.ts'
import { checkoutDefaults } from './settings/preferences.ts'
import { branchChatDraft } from './workspace/new-chat-draft.ts'

export const openedBranchChat = AppDef.update('OpenedBranchChat', ($, target) => {
  const draft = branchChatDraft($.model.newChatDraft, target, checkoutDefaults($.model.preferences))

  return $.combine(
    ($) => startedChat($, AppMessage.StartedChat({ project: target.project })),
    ($) => savedDraftUpdates.ChangedNewChatDraft($, AppMessage.ChangedNewChatDraft({ draft })),
  )
})
