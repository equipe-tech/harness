import type { ThreadId } from '@harness/contracts/ids'
import type { PullRequestBadge } from '@harness/contracts/pull-request'
import type { ThreadAlertPreview, ThreadSummary } from '@harness/contracts/workspace-rpc'
import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { threadStatus } from '#components/ThreadStatus'

import { inboxText } from '../inbox-text.ts'
import { statusGroups } from '../sidebar-order.ts'
import { activityAge } from '../thread-summary.ts'
import { inboxHeading } from './Inbox.ts'
import { rowPullRequest } from './PullRequestMark.ts'

type Overview = {
  readonly queue: ReadonlyArray<ThreadSummary>
  readonly previews: ReadonlyArray<ThreadAlertPreview>
  readonly now: number | null
  readonly badges: Readonly<Record<string, PullRequestBadge>>
}

type Actions<M> = {
  readonly picked: (id: ThreadId) => M
  readonly markSeen: M | undefined
}

const overviewRow = <M>(
  h: Html.H<M>,
  thread: ThreadSummary,
  { previews, now, badges }: Overview,
  picked: (id: ThreadId) => M,
) => {
  const { id, title, projectName, lastActivityAt } = thread
  const badge = badges[id]

  return h.li.key(id).children(
    h.button
      .class('inbox-row')
      .attrs({ type: 'button', 'data-inbox-thread': id })
      .on('click', picked(id))
      .children(
        h.span.class('inbox-row-title').children(title),
        h.span.class('inbox-row-text').children(inboxText(thread, previews)),
        badge && rowPullRequest(h, badge, true),
        h.span.class('inbox-row-project').children(projectName),
        h.span
          .class('inbox-row-age')
          .children(
            lastActivityAt === null || now === null ? '' : activityAge(lastActivityAt, now),
          ),
      ),
  )
}

const summary = (queue: ReadonlyArray<ThreadSummary>) => {
  const waiting = queue.filter(({ status }) => status === 'Waiting').length

  return waiting > 0 ? `${waiting} waiting for you` : ''
}

export const inboxOverview = <M>(
  h: Html.H<M>,
  overview: Overview,
  { picked, markSeen }: Actions<M>,
  toggles: View.Children<M, never>,
) => {
  const { queue } = overview

  return [
    h.header.class('sheet-header').children(
      ...toggles,
      h.div
        .class('title-text')
        .children(h.h1.children('Inbox'), h.span.class('title-where').children(summary(queue))),
      markSeen !== undefined &&
        h.button
          .class(buttonClass({ variant: 'ghost', size: 'xs' }))
          .attr('type', 'button')
          .on('click', markSeen)
          .children('Mark results as seen'),
    ),
    h.div.class('inbox-overview').children(
      queue.length === 0 && h.p.class('inbox-empty').children('All caught up.'),
      statusGroups(queue).map(({ status, threads }) =>
        h.section
          .key(status)
          .attr('data-status', status)
          .children(
            h.h2.children(
              threadStatus(h, status),
              inboxHeading(status),
              h.span.class('inbox-count').children(String(threads.length)),
            ),
            h.ul
              .attr('role', 'list')
              .children(threads.map((thread) => overviewRow(h, thread, overview, picked))),
          ),
      ),
    ),
  ]
}
