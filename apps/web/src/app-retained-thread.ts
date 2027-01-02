import type { ThreadDetail } from '@harness/contracts/workspace-rpc'

import { pendingReply } from './app-pending-reply.ts'
import type { H } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { uploadFailureText } from './workspace/attachment-draft.ts'
import { chipEditor } from './workspace/components/ChipEditor.ts'
import { composerFrame, composerRow, sendButton } from './workspace/components/Composer.ts'
import { threadContext } from './workspace/components/ComposerContext.ts'
import { replyBar } from './workspace/components/ReplyBar.ts'
import type { MentionScope } from './workspace/mention-catalog.ts'
import { withLengthNotice } from './workspace/message-draft.ts'
import { threadModelLabel } from './workspace/model-menu.ts'
import { blankDraft } from './workspace/thread-draft.ts'
import { composerFocus, threadComposerOwner } from './workspace/worker-panel.ts'

export const retainedEditor = (
  h: H,
  thread: ThreadDetail,
  state: AppModel,
  mentionScope: MentionScope | undefined,
) => {
  const { id } = thread
  const draft = state.drafts[id] ?? blankDraft
  const owner = threadComposerOwner(thread)

  return composerFrame(h, {
    label: owner === 'Side' ? 'Side chat reply' : 'Reply',
    live: true,
    drawer: undefined,
    notice: withLengthNotice(uploadFailureText(draft.uploadErrors), draft.message),
    submit: undefined,
    raised: [
      replyBar(h, pendingReply(id, draft)),
      composerRow(
        h,
        undefined,
        chipEditor(h, {
          message: draft.message,
          placeholder: 'Reply',
          readOnly: draft.sending,
          edit: (message, caret, rejected) =>
            AppMessage.EditedDraft({ id, message, caret, rejected }),
          moved: (caret) => AppMessage.MovedCaret({ id, caret }),
          entered: undefined,
          images: undefined,
          drawer: undefined,
          mentionScope,
          autofocusKey: id,
          focus: composerFocus(state.workerPanel, owner),
          ...(owner === 'Side' && { label: 'Side chat message' }),
        }),
        [sendButton(h, { sending: false, disabled: true })],
      ),
    ],
    context: threadContext(h, thread, threadModelLabel(h, thread)),
  })
}
