import type { ThreadId } from '@harness/contracts/ids'
import type { Html } from 'effect/ui/html'

import { messageMarkdown } from './MessageMarkdown.ts'

export const visualPreview = <M>(
  h: Html.H<M>,
  thread: ThreadId,
  scope: string,
  text: string,
  answered?: (text: string) => M,
) =>
  h.div
    .key(scope)
    .class('option-preview')
    .children(messageMarkdown(h, thread, scope, text, scope, 'Thread', undefined, answered))
