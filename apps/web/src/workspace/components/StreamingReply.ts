import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import type { Html } from 'effect/ui/html'

import { RevealReply } from '../reply-reveal.ts'
import { streamingRow } from '../thread-find-state.ts'
import { replySlots } from '../turns.ts'
import { replyOrigin } from './AssistantMessage.ts'
import { messageMarkdown } from './MessageMarkdown.ts'
import type { ThreadLinks } from './ThreadLink.ts'

export const streamingReply = <M>(
  h: Html.H<M>,
  thread: ThreadDetail,
  links: ThreadLinks<M> | undefined,
) =>
  thread.streaming &&
  messageMarkdown(
    h,
    thread.id,
    'streaming',
    thread.streaming,
    replySlots(thread.timeline).next,
    replyOrigin(thread),
    links?.pick,
  )
    .key('streaming')
    .class('message message-assistant')
    .attrs({
      'aria-label': 'Assistant',
      'aria-busy': 'true',
      'data-thread-find-text': '',
      'data-thread-find-row': streamingRow,
    })
    .onMount(RevealReply())
