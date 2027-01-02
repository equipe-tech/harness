import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { icon } from '#components/Icon'
import { projectAvatar } from '#components/ProjectAvatar'
import { threadStatus } from '#components/ThreadStatus'

import { reasonLabel } from '../channel-attention.ts'
import type { ChannelRowView } from '../channel-attention.ts'
import { RoomOpener } from './RoomOpener.ts'

export const channelRow = <M>(
  h: Html.H<M>,
  { group, reason, pressed, origin, open }: ChannelRowView<M>,
  projectName?: string,
): View.Content<M, never> =>
  (origin ? h.button.ref(RoomOpener) : h.button)
    .class('channel-row')
    .attrs({
      type: 'button',
      'aria-label': `Room for ${group}`,
      'aria-pressed': `${pressed}`,
      'aria-description':
        [projectName, reason && reasonLabel[reason]].filter(Boolean).join(', ') || undefined,
    })
    .on('click', open)
    .children(
      icon(h, 'thought'),
      h.span.class('truncate').children(projectName === undefined ? 'Room' : group),
      projectName !== undefined && projectAvatar(h, projectName),
      reason &&
        h.span
          .class('channel-reason')
          .children(
            threadStatus(h, 'Waiting'),
            h.span.class('truncate').children(reasonLabel[reason]),
          ),
    )
