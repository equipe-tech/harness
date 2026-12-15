import type { H } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { NewChat } from './workspace/components/NewChat.ts'

export const newChat = (
  h: H,
  { chatProject, chatStart, newChatDraft, newChatSave, preferences }: AppModel,
  listed: string | undefined,
) => {
  const { models, skillsInSlashMenu } = preferences
  const project = chatProject ?? listed ?? null
  const restore = newChatDraft && (chatProject === null || chatProject === newChatDraft.project)

  return NewChat(h, {
    key: `new-chat-${chatStart}`,
    props: {
      project,
      live: true,
      models,
      skillsInSlashMenu,
      draft: restore ? newChatDraft : null,
      saveFailed: newChatSave === 'Failed' && (newChatDraft === null || !!restore),
    },
    onEmit: {
      ChangedDraft: AppMessage.ChangedNewChatDraft,
      Submitted: AppMessage.SubmittedChat,
      FailedSubmission: AppMessage.FailedChatSubmission,
      Created: AppMessage.CreatedThread,
    },
    fallback: () =>
      h.div
        .class('workspace-notice')
        .attr('role', 'alert')
        .children('Could not open a new chat. Refresh to try again.'),
  })
}
