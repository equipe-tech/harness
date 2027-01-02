import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import type { Html } from 'effect/ui/html'

import { ReadAloudButton } from '../../read-aloud/ReadAloudButton.ts'
import { isWorker } from '../thread-summary.ts'
import type { Message } from '../turns.ts'
import { CopyButton } from './CopyButton.ts'
import { messageMarkdown } from './MessageMarkdown.ts'
import { messageTime } from './MessageTime.ts'
import type { PickThread } from './ThreadLink.ts'
import { usageSummary } from './UsageMeter.ts'

export const replyOrigin = (thread: Pick<ThreadDetail, 'coordinator' | 'sideChat'>) =>
  isWorker(thread) ? 'Worker' : 'Thread'

export const assistantMessage = <M>(
  h: Html.H<M>,
  entry: Message,
  thread: ThreadId,
  sentAt: number | null,
  slot: number,
  origin: 'Thread' | 'Worker',
  pick?: PickThread<M>,
) =>
  h.div
    .key(String(entry.sequence))
    .class('message message-assistant')
    .attrs({ 'aria-label': entry.role, 'data-entry': String(entry.sequence) })
    .children(
      messageMarkdown(h, thread, String(entry.sequence), entry.text, slot, origin, pick),
      h.div.class('message-actions').children(
        entry.runUsage && usageSummary(h, entry.runUsage),
        sentAt !== null && messageTime(h, sentAt),
        CopyButton(h, {
          key: `copy-${thread}-${entry.sequence}`,
          props: { text: entry.text, label: 'Copy message' },
        }),
        ReadAloudButton(h, {
          key: `read-${thread}-${entry.sequence}`,
          props: { thread, entry: entry.sequence, reply: entry.text },
        }),
      ),
    )
