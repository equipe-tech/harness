import type { PullRequestBadge } from '@harness/contracts/pull-request'
import type { ThreadDetail, ThreadSummary } from '@harness/contracts/workspace-rpc'
import type { Html } from 'effect/ui/html'

import { threadStatus, threadStatusLabel } from '#components/ThreadStatus'

import { arrivalAttributes, FocusArrival } from '../arrival-focus.ts'
import { hasOpenRun, waitText } from '../thread-summary.ts'
import { titlePullRequest } from './PullRequestMark.ts'
import { ThreadUsage } from './ThreadUsage.ts'

type TitleBar<M> = {
  readonly title: string | undefined
  readonly arrived?: boolean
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
      running: hasOpenRun(detail),
    },
  })
}

const heading = <M>(h: Html.H<M>, { title, summary, detail, arrived = false }: TitleBar<M>) => {
  if (title === undefined) {
    return undefined
  }

  const element = h.h1
    .key(summary?.id ?? detail?.id ?? 'title')
    .class('truncate')
    .attrs(arrivalAttributes(arrived))
    .children(title)

  return arrived ? element.onMount(FocusArrival({ target: 'Heading' })) : element
}

export const threadTitleBar = <M>(h: Html.H<M>, bar: TitleBar<M>) => {
  const { summary, detail, pullRequest } = bar
  const shown = detail ?? summary
  const where = location(summary, detail)

  return [
    shown &&
      h.span
        .class('title-status')
        .attr('role', 'status')
        .children(
          threadStatus(h, shown.status),
          h.span
            .class('visually-hidden')
            .children(waitText(shown) ?? threadStatusLabel[shown.status]),
        ),
    h.div
      .class('title-text')
      .children(
        heading(h, bar),
        where &&
          h.span.class('title-where truncate').attrs({ title: detail?.project }).children(where),
        where && h.span.class('desktop-title-divider').attr('aria-hidden', 'true').children('/'),
      ),
    pullRequest && titlePullRequest(h, pullRequest.badge, pullRequest.opened),
    usage(h, detail),
  ]
}
