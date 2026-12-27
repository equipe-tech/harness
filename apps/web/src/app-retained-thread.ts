import type { ThreadDetail } from '@harness/contracts/workspace-rpc'

import type { H } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { chipEditor } from './workspace/components/ChipEditor.ts'
import { composerFrame, composerToolbar, sendButton } from './workspace/components/Composer.ts'
import type { MentionScope } from './workspace/mention-catalog.ts'
import { modelLabel } from './workspace/model-menu.ts'
import { blankDraft } from './workspace/thread-draft.ts'

export const retainedEditor = (
  h: H,
  thread: ThreadDetail,
  state: AppModel,
  mentionScope: MentionScope | undefined,
) => {
  const { id } = thread
  const draft = state.drafts[id] ?? blankDraft

  return composerFrame(h, {
    label: 'Reply',
    live: true,
    drawer: undefined,
    notice: undefined,
    submit: undefined,
    raised: [
      chipEditor(h, {
        message: draft.message,
        placeholder: 'Reply',
        readOnly: draft.sending,
        edit: (message, caret) => AppMessage.EditedDraft({ id, message, caret }),
        moved: (caret) => AppMessage.MovedCaret({ id, caret }),
        entered: undefined,
        images: undefined,
        drawer: undefined,
        mentionScope,
        autofocusKey: id,
      }),
      composerToolbar(h, modelLabel(h, thread), undefined, [
        sendButton(h, { sending: false, disabled: true }),
      ]),
    ],
    context: undefined,
  })
}
