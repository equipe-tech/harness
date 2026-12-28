import type { Html } from 'effect/ui/html'

import { icon } from '#components/Icon'
import { threadStatus } from '#components/ThreadStatus'

import { sideStatusLabel } from '../side-chats.ts'
import type { SideStatus } from '../side-chats.ts'

export const sideChatMark = <M>(h: Html.H<M>, side: SideStatus | undefined) =>
  side &&
  h.span
    .class('row-side-chat')
    .attrs({ role: 'img', 'aria-label': sideStatusLabel[side], title: sideStatusLabel[side] })
    .children(icon(h, 'thought'), threadStatus(h, side))
