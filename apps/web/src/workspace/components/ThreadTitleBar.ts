import type { ThreadDetail, ThreadSummary } from '@harness/contracts/workspace-rpc'
import type { Html } from 'effect/ui/html'

import { threadStatus, threadStatusLabel } from '#components/ThreadStatus'

import { usageMeter } from './UsageMeter.ts'

type TitleBar = {
  readonly title: string
  readonly summary: ThreadSummary | undefined
  readonly detail: ThreadDetail | undefined
}

const location = (detail: ThreadDetail | undefined) =>
  [detail?.branch, detail?.host].filter(Boolean).join(' · ')

const usage = <M>(h: Html.H<M>, meters: ThreadDetail['meters']) =>
  meters &&
  h.div
    .class('metrics')
    .children(
      meters.context !== undefined && usageMeter(h, 'Context', meters.context),
      meters.quota && usageMeter(h, 'Quota', meters.quota.usedPercent),
    )

export const threadTitleBar = <M>(h: Html.H<M>, { title, summary, detail }: TitleBar) => {
  const status = detail?.status ?? summary?.status
  const where = location(detail)

  return [
    status && threadStatus(h, status, threadStatusLabel[status]),
    h.h1.class('truncate').children(title),
    where && h.span.class('title-where truncate').children(where),
    usage(h, detail?.meters),
  ]
}
