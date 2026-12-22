import type { PullRequestBadge } from '@harness/contracts/pull-request'
import type { ThreadDetail, ThreadSummary } from '@harness/contracts/workspace-rpc'
import type { Html } from 'effect/ui/html'

import { threadStatus, threadStatusLabel } from '#components/ThreadStatus'

import { titlePullRequest } from './PullRequestMark.ts'
import { ThreadUsage } from './ThreadUsage.ts'

type TitleBar<M> = {
  readonly title: string | undefined
  readonly summary: ThreadSummary | undefined
  readonly detail: ThreadDetail | undefined
  readonly pullRequest?: { readonly badge: PullRequestBadge; readonly opened: M } | undefined
}

const location = (summary: ThreadSummary | undefined, detail: ThreadDetail | undefined) =>
  [detail?.projectName ?? summary?.projectName, detail?.branch, detail?.host]
    .filter(Boolean)
    .join(' · ')

const usage = <M>(h: Html.H<M>, detail: ThreadDetail | undefined) => {
  if (!detail || (!detail.meters && !detail.runUsage)) {
    return undefined
  }

  return ThreadUsage(h, {
    key: `usage-${detail.id}`,
    props: {
      ...(detail.runUsage && { runUsage: detail.runUsage }),
      meters: detail.meters ?? {},
      running: detail.status === 'Running' || detail.status === 'Waiting',
    },
  })
}

export const threadTitleBar = <M>(
  h: Html.H<M>,
  { title, summary, detail, pullRequest }: TitleBar<M>,
) => {
  const status = detail?.status ?? summary?.status
  const where = location(summary, detail)

  return [
    status &&
      h.span
        .class('title-status')
        .attr('role', 'status')
        .children(
          threadStatus(h, status),
          h.span.class('visually-hidden').children(threadStatusLabel[status]),
        ),
    h.div
      .class('title-text')
      .children(
        title !== undefined && h.h1.class('truncate').children(title),
        where &&
          h.span.class('title-where truncate').attrs({ title: detail?.project }).children(where),
        where && h.span.class('desktop-title-divider').attr('aria-hidden', 'true').children('/'),
      ),
    pullRequest && titlePullRequest(h, pullRequest.badge, pullRequest.opened),
    usage(h, detail),
  ]
}
