import { AsyncResult } from 'effect/reactivity'
import type { View } from 'effect/ui'

import { groupDraftRecovery } from './app-group-draft-recovery.ts'
import type { H, WorkspaceResult } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import type { CheckoutDefaults } from './settings/checkout-defaults.ts'
import { checkoutDefaults } from './settings/preferences.ts'
import { environmentBanner } from './workspace/components/EnvironmentNotice.ts'
import { EnvironmentPicker } from './workspace/components/EnvironmentPicker.ts'
import { preparationNotice } from './workspace/components/EnvironmentSections.ts'
import { NewChat } from './workspace/components/NewChat.ts'
import { isRemote, remoteEnvironment } from './workspace/environments.ts'
import { leavingThreads } from './workspace/leaving-threads.ts'
import { mentionRows } from './workspace/mention-rows.ts'
import { groupDraftKey, startedDraft } from './workspace/new-chat-draft.ts'
import { chatFailure, showsNormalDraft } from './workspace/new-chat-start.ts'

const normalDraft = (model: AppModel) => {
  const { newChatDraft, newChatSave, newChatFailure } = model
  const restore = showsNormalDraft(model)

  return {
    draft: restore ? newChatDraft : null,
    error: restore ? chatFailure(newChatDraft, newChatFailure) : null,
    saveFailed: newChatSave === 'Failed' && (newChatDraft === null || restore),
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

const environmentPicker = (h: H, { environments }: AppModel) =>
  environments === null
    ? undefined
    : EnvironmentPicker(h, {
        key: 'environment',
        props: {
          active: environments.active,
          entries: environments.entries.map(({ id, name, state, reason }) => ({
            id,
            name,
            state,
            ...(reason !== undefined && { reason }),
          })),
        },
        onEmit: {
          Chose: ({ id }) => AppMessage.ChoseEnvironment({ id, newChat: true }),
          RequestedConnection: ({ id }) => AppMessage.ConnectedEnvironment({ id }),
          RequestedRefresh: () => AppMessage.RefreshedEnvironments(),
        },
      })

const destination = (model: AppModel) =>
  isRemote(model)
    ? { remote: true, offline: remoteEnvironment(model)?.state !== 'Online' }
    : undefined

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

  return NewChat(h, {
    key: `new-chat-${chatStart}`,
    slots: {
      header,
      environment: environmentPicker(h, model),
      recovery: [
        environmentBanner(h, model, true),
        preparationNotice(h, model),
        groupDraftRecovery(h, model, workspace),
      ],
    },
    props: {
      project,
      models,
      skillsInSlashMenu,
      checkoutDefaults: defaults,
      leaving: leavingThreads(model),
      ...(AsyncResult.isSuccess(workspace) && { threads: mentionRows(workspace.value.threads) }),
      ...editor,
      ...destination(model),
    },
    onEmit: {
      ChangedDestination: () => AppMessage.ChangedDestination(),
      ChangedDraft: ({ draft }) => AppMessage.ChangedNewChatDraft({ draft, start: chatStart }),
      Submitted: ({ _tag, ...submitted }) =>
        AppMessage.SubmittedChat({ ...submitted, start: chatStart }),
      FailedSubmission: AppMessage.FailedChatSubmission,
      Created: AppMessage.CreatedThread,
      PreparedRepository: ({ repository }) => AppMessage.PreparedRepository({ repository }),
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
