import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'
import { threadStatus } from '#components/ThreadStatus'

import { attentionShortcuts, InboxFilter } from '../inbox.ts'
import type { AttentionStep } from '../inbox.ts'
import { attentionTarget, filteredInbox } from '../sidebar-order.ts'

type InboxState = {
  readonly selected: ThreadId | null
  readonly inboxFilter: InboxFilter
}

type InboxActions<M> = {
  readonly filteredInbox: (filter: InboxFilter) => M
  readonly steppedAttention: (step: AttentionStep) => M
}

const stepIcon = <M>(h: Html.H<M>, step: AttentionStep) => {
  switch (step) {
    case 'Previous':
      return icon(h, 'chevronUp')
    case 'Next':
      return icon(h, 'chevronDown')
    case 'Waiting':
      return threadStatus(h, 'Waiting')
    case 'Unread':
      return threadStatus(h, 'Done')
  }
}

const stepButton = buttonClass({ size: 'xs', variant: 'ghost', iconOnly: true })

export const inbox = <M, R>(
  h: Html.H<M>,
  queue: ReadonlyArray<ThreadSummary>,
  { selected, inboxFilter }: InboxState,
  actions: InboxActions<M>,
  activity: (threads: ReadonlyArray<ThreadSummary>) => View.Content<M, R>,
) => {
  const shown = filteredInbox(queue, inboxFilter)

  return h.div.class('inbox').children(
    h.div.class('inbox-steps').children(
      h.h2('Up next'),
      attentionShortcuts.map(({ key, label, step }) =>
        h.button
          .key(step)
          .class(stepButton)
          .attrs({
            type: 'button',
            'aria-label': label,
            'aria-keyshortcuts': `Alt+Shift+${key}`,
            title: `${label} · Alt+Shift+${key.slice(5)}`,
          })
          .disabled(attentionTarget(queue, selected, step) === undefined)
          .on('click', actions.steppedAttention(step))
          .children(stepIcon(h, step)),
      ),
    ),
    h.div
      .class('inbox-filters')
      .attrs({ role: 'group', 'aria-label': 'Filter Inbox' })
      .children(
        InboxFilter.literals.map((filter) =>
          h.button
            .key(filter)
            .class(
              buttonClass({ size: 'xs', variant: filter === inboxFilter ? 'secondary' : 'ghost' }),
            )
            .attrs({ type: 'button', 'aria-pressed': `${filter === inboxFilter}` })
            .on('click', actions.filteredInbox(filter))
            .children(filter === 'Done' ? 'Unread' : filter),
        ),
      ),
    h.p
      .class('inbox-hint')
      .children('Opening a result marks it seen. Questions stay until answered.'),
    shown.length > 0
      ? activity(shown)
      : h.p
          .class('search-empty')
          .children(queue.length === 0 ? 'All caught up.' : 'No matching threads.'),
  )
}
