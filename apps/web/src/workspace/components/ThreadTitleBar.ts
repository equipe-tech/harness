import type { ThreadDetail, ThreadSummary } from '@harness/contracts/workspace-rpc'
import type { Html } from 'effect/ui/html'

import { threadStatus, threadStatusLabel } from '#components/ThreadStatus'

import { ThreadUsage } from './ThreadUsage.ts'

type TitleBar = {
  readonly title: string
  readonly summary: ThreadSummary | undefined
  readonly detail: ThreadDetail | undefined
}

const location = (detail: ThreadDetail | undefined) =>
  [detail?.projectName, detail?.branch, detail?.host].filter(Boolean).join(' · ')

const usage = <M>(h: Html.H<M>, detail: ThreadDetail | undefined) => {
  const meters = detail?.meters

  if (!meters) {
    return undefined
  }

  return ThreadUsage(h, {
    key: `usage-${detail.id}`,
    props: {
      ...(detail.runUsage && { runUsage: detail.runUsage }),
      meters,
      running: detail.status === 'Running' || detail.status === 'Waiting',
    },
  })
}

export const threadTitleBar = <M>(h: Html.H<M>, { title, summary, detail }: TitleBar) => {
  const status = detail?.status ?? summary?.status
  const where = location(detail)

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
        h.h1.class('truncate').children(title),
        where &&
          h.span.class('title-where truncate').attrs({ title: detail?.project }).children(where),
      ),
    usage(h, detail),
  ]
}
