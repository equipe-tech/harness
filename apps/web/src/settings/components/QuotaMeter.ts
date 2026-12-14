import type { Quota } from '@harness/contracts/provider-quota'
import type { Html } from 'effect/ui/html'

import { quotaResetLabel, quotaResetTitle, quotaWindowLabel } from '../quota-window.ts'

export const quotaBar = <M>(h: Html.H<M>, percent: number, label: string) =>
  h.meter.attrs({ min: '0', max: '100', value: String(percent), 'aria-label': label })

export const compactQuota = <M>(h: Html.H<M>, quota: Quota, now: number | null, owner: string) => {
  const window = quotaWindowLabel(quota.window)

  return h.div
    .key(String(quota.window))
    .class('quota-line')
    .children(
      h.span.class('quota-window').children(window),
      h.div
        .class('quota')
        .attr('data-limit', quota.usedPercent >= 100 ? '' : undefined)
        .children(
          quotaBar(h, quota.usedPercent, `${owner} ${window} quota`),
          h.span.class('quota-percent').children(`${quota.usedPercent}%`),
          h.span
            .class('quota-reset')
            .attr('title', quotaResetTitle(quota.resetsAt))
            .children(now === null ? '' : quotaResetLabel(quota.resetsAt, now)),
        ),
    )
}
