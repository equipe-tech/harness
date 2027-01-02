import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import type { Html } from 'effect/ui/html'

import { replySlots } from '../turns.ts'
import type { Message } from '../turns.ts'
import { assistantMessage, replyOrigin } from './AssistantMessage.ts'
import type { ReplyTo } from './ReplyButton.ts'
import type { ThreadLinks } from './ThreadLink.ts'

export const replyView = <M>(
  h: Html.H<M>,
  entry: Message,
  thread: ThreadDetail,
  sentAt: number | null,
  links: ThreadLinks<M> | undefined,
  replyTo: ReplyTo<M> | undefined,
) => {
  const slot = replySlots(thread.timeline).saved.get(entry.sequence) ?? entry.sequence

  return h.lazy(
    assistantMessage<M>,
    entry,
    thread.id,
    sentAt,
    slot,
    replyOrigin(thread),
    links?.pick,
    replyTo,
  )
}
