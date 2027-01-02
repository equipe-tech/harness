import type { ThreadId } from '@harness/contracts/ids'
import type { PullRequestBadge } from '@harness/contracts/pull-request'
import type { ThreadAlertPreview, ThreadSummary } from '@harness/contracts/workspace-rpc'
import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { threadStatus } from '#components/ThreadStatus'

import { arrivalAttributes, FocusArrival } from '../arrival-focus.ts'
import { inboxText } from '../inbox-text.ts'
import { statusGroups } from '../sidebar-order.ts'
import { activityAge } from '../thread-summary.ts'
import { inboxHeading } from './Inbox.ts'
import { rowPullRequest } from './PullRequestMark.ts'
import { threadSections } from './ThreadSections.ts'

type Overview = {
  readonly queue: ReadonlyArray<ThreadSummary>
  readonly previews: ReadonlyArray<ThreadAlertPreview>
  readonly now: number | null
  readonly badges: Readonly<Record<string, PullRequestBadge>>
  readonly arrived?: boolean
}

type Actions<M> = {
  readonly picked: (id: ThreadId) => M
  readonly markSeen: M | undefined
}

type Others<M> = {
  readonly waiting: number
  readonly sections: ReadonlyArray<View.Content<M, never>>
}

const overviewRow = <M>(
  h: Html.H<M>,
  thread: ThreadSummary,
  { previews, now, badges }: Overview,
  picked: (id: ThreadId) => M,
  position: number,
  count: number,
) => {
  const { id, title, projectName, lastActivityAt } = thread
  const badge = badges[id]

  return h.li
    .key(id)
    .attrs({
      'data-window-key': `thread:${id}`,
      'aria-posinset': String(position),
      'aria-setsize': String(count),
    })
    .children(
      h.button
        .class('inbox-row')
        .attrs({ type: 'button', 'data-inbox-thread': id })
        .on('click', picked(id))
        .children(
          h.span.class('inbox-row-title').children(title),
          h.span.class('inbox-row-text').children(inboxText(thread, previews)),
          badge && rowPullRequest(h, badge, true),
          h.span.class('inbox-row-project truncate').children(projectName),
          h.span
            .class('inbox-row-age')
            .children(
              lastActivityAt === null || now === null ? '' : activityAge(lastActivityAt, now),
            ),
        ),
    )
}

export const attentionSections = <M>(
  h: Html.H<M>,
  key: string,
  overview: Overview,
  picked: (id: ThreadId) => M,
) =>
  threadSections(h, {
    key,
    surface: 'Inbox',
    kind: 'sections',
    element: h.div.class('inbox-queue'),
    sections: statusGroups(overview.queue).map(({ status, threads }) => ({
      key: status,
      element: h.section.attr('data-status', status),
      heading: () =>
        h.h2.children(
          threadStatus(h, status),
          inboxHeading(status),
          h.span.class('inbox-count').children(String(threads.length)),
        ),
      threads,
      row: (thread, position, count) => overviewRow(h, thread, overview, picked, position, count),
    })),
  })

const summary = (queue: ReadonlyArray<ThreadSummary>, elsewhere: number) => {
  const waiting = elsewhere + queue.filter(({ status }) => status === 'Waiting').length

  return waiting > 0 ? `${waiting} waiting for you` : ''
}

export const inboxOverview = <M, R = never>(
  h: Html.H<M>,
  overview: Overview,
  { picked, markSeen }: Actions<M>,
  toggles: View.Children<M, never>,
  notice?: View.Input<M, R>,
  others: Others<M> = { waiting: 0, sections: [] },
) => {
  const { queue, arrived = false } = overview
  const heading = h.h1.attrs(arrivalAttributes(arrived)).children('Inbox')

  return [
    h.header.class('sheet-header').children(
      ...toggles,
      h.div
        .class('title-text')
        .children(
          arrived ? heading.onMount(FocusArrival({ target: 'Heading' })) : heading,
          h.span.class('title-where').children(summary(queue, others.waiting)),
        ),
      markSeen !== undefined &&
        h.button
          .class(buttonClass({ variant: 'ghost', size: 'xs' }))
          .attr('type', 'button')
          .on('click', markSeen)
          .children('Mark results as seen'),
    ),
    h.div
      .class('inbox-overview')
      .children(
        notice,
        queue.length + others.sections.length === 0 &&
          h.p.class('inbox-empty').children('All caught up.'),
        queue.length > 0 && attentionSections(h, 'inbox', overview, picked),
        others.sections,
      ),
  ]
}
