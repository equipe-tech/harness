import type { View } from 'effect/ui'

import type { H } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { NewChat } from './workspace/components/NewChat.ts'

export const newChat = (
  h: H,
  { chatProject, chatStart, newChatDraft, newChatSave, preferences }: AppModel,
  listed: string | undefined,
  header: View.Content<typeof AppMessage.Type>,
) => {
  const { models, skillsInSlashMenu } = preferences
  const project = chatProject ?? listed ?? null
  const restore = newChatDraft && (chatProject === null || chatProject === newChatDraft.project)

  return NewChat(h, {
    key: `new-chat-${chatStart}`,
    slots: { header },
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
