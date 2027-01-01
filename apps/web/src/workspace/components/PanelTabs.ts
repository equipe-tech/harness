import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'
import { ReturnFocus } from '#components/ReturnFocus'
import { threadStatus } from '#components/ThreadStatus'

import { SideChatsTab } from '../side-chats.ts'
import { panelTab } from './PullRequestTabs.ts'

type Status = ThreadSummary['status']

export const closeTab = <M>(h: Html.H<M>, label: string, close: M) =>
  h.button
    .class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }))
    .attrs({ type: 'button', 'aria-label': label })
    .onMount(ReturnFocus({ container: '.worker-tab-list', target: '[data-worker-overview]' }))
    .on('click', close)
    .children(icon(h, 'close'))

export const activityTab = <M>(
  h: Html.H<M>,
  title: string,
  status: Status,
  active: boolean,
  open: M,
  close: M,
  label: string,
) =>
  h.div
    .key(label)
    .class('worker-tab')
    .children(
      panelTab(h, active, open)
        .attr('title', title)
        .children(threadStatus(h, status), h.span.class('truncate').children(title)),
      closeTab(h, label, close),
    )

export type SideChatsView<M, R> = {
  readonly opened: M
  readonly count: number
  readonly body: () => View.Input<M, R>
}

export const sideChatsTab = <M, R>(
  h: Html.H<M>,
  { opened, count }: SideChatsView<M, R>,
  active: boolean,
) =>
  h.div
    .key('side-chats')
    .class('worker-tab')
    .children(
      panelTab(h, active, opened)
        .ref(SideChatsTab)
        .attr('aria-label', count > 0 ? `Side chats, ${count} open` : 'Side chats')
        .children('Chats', count > 0 && h.span.class('pull-request-count').children(String(count))),
    )

export const participantsTab = <M, R>(
  h: Html.H<M>,
  { opened, count }: SideChatsView<M, R>,
  active: boolean,
) =>
  h.div
    .key('participants')
    .class('worker-tab participants-tab')
    .children(
      panelTab(h, active, opened)
        .attr('aria-label', count > 0 ? `Participants, ${count}` : 'Participants')
        .children(
          'Participants',
          count > 0 && h.span.class('pull-request-count').children(String(count)),
        ),
    )

export const roomTab = <M>(h: Html.H<M>, opened: M, active: boolean) =>
  h.div
    .key('room')
    .class('worker-tab room-tab')
    .children(panelTab(h, active, opened).children('Room'))
