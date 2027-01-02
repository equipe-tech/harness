import { citationLabel } from '@harness/contracts/assistant-citation'
import type { RepliedResponse } from '@harness/contracts/replied-response'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { namedHint } from '#components/ControlHint'
import { icon } from '#components/Icon'

export type PendingReply<M> = {
  readonly response: RepliedResponse
  readonly locked: boolean
  readonly followed: (response: RepliedResponse) => M
  readonly cancelled: M
}

export const replyBar = <M>(h: Html.H<M>, reply: PendingReply<M> | undefined) =>
  reply !== undefined &&
  h.div
    .key('composer-reply')
    .class('composer-reply')
    .attrs({ role: 'group', 'aria-label': 'Pending reply' })
    .children(
      icon(h, 'reply'),
      h.span.class('composer-reply-title').children('Replying to'),
      h.button
        .class('composer-reply-source')
        .attrs({ type: 'button', dir: 'auto' })
        .on('click', () => reply.followed(reply.response))
        .children(citationLabel(reply.response)),
      h.button
        .class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }))
        .attrs({ type: 'button', ...namedHint('Cancel reply') })
        .disabled(reply.locked)
        .on('click', () => reply.cancelled)
        .children(icon(h, 'close')),
    )
