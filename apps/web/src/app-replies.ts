import type { ThreadId } from '@harness/contracts/ids'
import type { RepliedResponse } from '@harness/contracts/replied-response'

import { chatThread } from './app-chat-thread.ts'
import { activeComposer } from './app-composer.ts'
import { AppDef } from './app-definition.ts'
import type { AppUpdate } from './app-definition.ts'
import { changedDraft } from './app-saved-drafts.ts'
import { composerThread } from './app-sheet.ts'
import { FocusThreadComposer } from './workspace/composer-field.ts'
import { blankDraft, updateDraft } from './workspace/thread-draft.ts'

const withPendingReply = ($: AppUpdate, id: ThreadId, reply: RepliedResponse | null) =>
  $.combine(
    ($) =>
      $.evolve({
        drafts: (drafts) => updateDraft(drafts, id, (draft) => ({ ...draft, reply, error: null })),
      }),
    changedDraft($.model, id),
    ($) => $.run(FocusThreadComposer.make({ thread: id })),
  )

const isLocked = ({ model }: AppUpdate, id: ThreadId) => (model.drafts[id] ?? blankDraft).sending

export const replyUpdates = {
  RepliedToResponse: AppDef.update('RepliedToResponse', ($, { thread: id, response }) => {
    const thread = composerThread($.queries.workspace, chatThread($, id), {
      ...$.model,
      selected: id,
    })

    return thread === undefined || !activeComposer($, id) || isLocked($, id)
      ? $.model
      : withPendingReply($, id, response)
  }),
  CancelledReply: AppDef.update('CancelledReply', ($, { thread: id }) =>
    isLocked($, id) ? $.model : withPendingReply($, id, null),
  ),
}
