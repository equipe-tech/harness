import type { PullRequestBadge } from '@harness/contracts/pull-request'
import type { ThreadDetail, ThreadSummary } from '@harness/contracts/workspace-rpc'
import type { Html } from 'effect/ui/html'

import { badgeClass } from '#components/Badge'
import { threadStatus, threadStatusLabel } from '#components/ThreadStatus'

import { arrivalAttributes, FocusArrival } from '../arrival-focus.ts'
import { captainLabel } from '../project-captain.ts'
import { waitText } from '../thread-summary.ts'
import { titlePullRequest } from './PullRequestMark.ts'

type TitleBar<M> = {
  readonly title: string | undefined
  readonly arrived?: boolean
  readonly summary: ThreadSummary | undefined
  readonly detail: ThreadDetail | undefined
  readonly pullRequest?: { readonly badge: PullRequestBadge; readonly opened: M } | undefined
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
  const role = summary?.captain ?? detail?.captain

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
        role &&
          h.span.class(badgeClass({ size: 'sm' }), 'captain-label').children(captainLabel[role]),
      ),
    pullRequest && titlePullRequest(h, pullRequest.badge, pullRequest.opened),
  ]
}
