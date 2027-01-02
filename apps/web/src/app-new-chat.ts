import { AsyncResult } from 'effect/reactivity'
import type { View } from 'effect/ui'

import { groupDraftRecovery } from './app-group-draft-recovery.ts'
import type { H, WorkspaceResult } from './app-sheet.ts'
import { stashSlots } from './app-stash-view.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import type { CheckoutDefaults } from './settings/checkout-defaults.ts'
import { checkoutDefaults } from './settings/preferences.ts'
import { NewChat } from './workspace/components/NewChat.ts'
import { leavingThreads } from './workspace/leaving-threads.ts'
import { mentionRows } from './workspace/mention-rows.ts'
import { groupDraftKey, startedDraft } from './workspace/new-chat-draft.ts'
import { chatStashOwner, isStashBusy, stashNotice } from './workspace/stash-panel.ts'

const normalDraft = ({ chatProject, newChatDraft, newChatSave }: AppModel) => {
  const restore = newChatDraft && (chatProject === null || chatProject === newChatDraft.project)

  return {
    draft: restore ? newChatDraft : null,
    saveFailed: newChatSave === 'Failed' && (newChatDraft === null || !!restore),
  }
}

const chatDraft = (model: AppModel, defaults: CheckoutDefaults) => {
  const { chatProject, chatGroup, groupDrafts } = model

  if (chatGroup !== null && chatProject !== null) {
    const entry = groupDrafts[groupDraftKey(chatProject, chatGroup)]

    return {
      draft: entry?.draft ?? { ...startedDraft(defaults), project: chatProject, group: chatGroup },
      saveFailed: entry?.save === 'Failed',
      error: entry?.error ?? null,
    }
  }

  return normalDraft(model)
}

export const newChat = (
  h: H,
  model: AppModel,
  listed: string | undefined,
  header: View.Content<typeof AppMessage.Type>,
  workspace: WorkspaceResult,
) => {
  const { chatProject, chatStart, preferences } = model
  const { models, skillsInSlashMenu } = preferences
  const defaults = checkoutDefaults(preferences)
  const editor = chatDraft(model, defaults)
  const project = editor.draft?.project ?? chatProject ?? listed ?? null
  const owner = chatStashOwner(model)
  const { badge, tray } = stashSlots(h, model, owner)
  const notice = stashNotice(model.stash, owner)

  return NewChat(h, {
    key: `new-chat-${chatStart}`,
    slots: {
      header,
      recovery: groupDraftRecovery(h, model, workspace),
      stashBadge: badge && h.div.class('composer-pills').children(badge),
      stashTray: tray,
    },
    props: {
      project,
      models,
      skillsInSlashMenu,
      checkoutDefaults: defaults,
      leaving: leavingThreads(model),
      ...(AsyncResult.isSuccess(workspace) && { threads: mentionRows(workspace.value.threads) }),
      stashing: isStashBusy(model.stash, owner),
      ...(notice !== undefined && { stashNotice: notice }),
      ...editor,
    },
    onEmit: {
      RequestedStash: ({ repeated }) => AppMessage.RequestedStash({ owner, repeated }),
      ChangedDraft: ({ draft }) => AppMessage.ChangedNewChatDraft({ draft, start: chatStart }),
      Submitted: ({ _tag, ...submitted }) =>
        AppMessage.SubmittedChat({ ...submitted, start: chatStart }),
      FailedSubmission: AppMessage.FailedChatSubmission,
      Created: AppMessage.CreatedThread,
    },
    fallback: () =>
      h.div
        .class('new-chat-sheet')
        .children(
          header,
          h.div
            .class('workspace-notice')
            .attr('role', 'alert')
            .children('Could not open a new chat. Refresh to try again.'),
        ),
  })
}
