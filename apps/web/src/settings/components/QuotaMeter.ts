import type { Quota } from '@harness/contracts/provider-quota'
import type { Html } from 'effect/ui/html'

import { quotaResetLabel, quotaResetTitle, quotaWindowLabel } from '../quota-window.ts'

export const quotaMeter = <M>(
  h: Html.H<M>,
  quota: Quota,
  now: number | null,
  { label, reset }: { readonly label: string; readonly reset: (text: string) => string },
) =>
  h.div
    .class('quota')
    .attr('data-limit', quota.usedPercent >= 100 ? '' : undefined)
    .children(
      h.meter.attrs({
        min: '0',
        max: '100',
        value: String(quota.usedPercent),
        'aria-label': label,
      }),
      h.span.class('quota-percent').children(`${quota.usedPercent}%`),
      h.span
        .class('quota-reset')
        .attr('title', quotaResetTitle(quota.resetsAt))
        .children(now === null ? '' : reset(quotaResetLabel(quota.resetsAt, now))),
    )

export const compactQuota = <M>(h: Html.H<M>, quota: Quota, now: number | null, owner: string) => {
  const window = quotaWindowLabel(quota.window)

  return h.div
    .key(String(quota.window))
    .class('quota-line')
    .children(
      h.span.class('quota-window').children(window),
      quotaMeter(h, quota, now, { label: `${owner} ${window} quota`, reset: (text) => text }),
    )
}
