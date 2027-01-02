import type { ThreadId } from '@harness/contracts/ids'

import { AppMessage } from './app-state.ts'
import type { PendingReply } from './workspace/components/ReplyBar.ts'
import type { ThreadDraft } from './workspace/thread-draft.ts'

export const pendingReply = (
  thread: ThreadId,
  { reply, sending }: Pick<ThreadDraft, 'reply' | 'sending'>,
): PendingReply<typeof AppMessage.Type> | undefined =>
  reply === null
    ? undefined
    : {
        response: reply,
        locked: sending,
        followed: (citation) => AppMessage.FollowedCitation({ from: thread, citation }),
        cancelled: AppMessage.CancelledReply({ thread }),
      }
