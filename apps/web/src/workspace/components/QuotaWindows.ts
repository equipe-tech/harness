import type { Quota } from '@harness/contracts/provider-quota'
import type { Html } from 'effect/ui/html'
import { Popover } from 'effect/ui/kit'

import { quotaLimitName, quotaResetCountdown } from '../../settings/quota-window.ts'
import { usageMeter } from './UsageMeter.ts'

const windowReset = <M>(h: Html.H<M>, quota: Quota, now: number) =>
  h.div
    .key(String(quota.window))
    .class('quota-limit-reset')
    .attr('data-limit', quota.usedPercent >= 100 ? '' : undefined)
    .children(
      h.dt(`${quotaLimitName(quota.window)} limit`),
      h.dd.class('metric-value').children(`${quota.usedPercent}%`),
      h.dd(quotaResetCountdown(quota.resetsAt, now)),
    )

export const quotaWindows = <M>(
  h: Html.H<M>,
  windows: ReadonlyArray<Quota>,
  now: number,
  open: boolean,
  changed: (open: boolean) => M,
) =>
  Popover(h, {
    props: { open, side: 'top', align: 'end', sideOffset: 6, collisionPadding: 8 },
    onEmit: {
      RequestedOpen: () => changed(true),
      RequestedClose: () => changed(false),
      Settled: () => undefined,
    },
    view: (popover) =>
      h.div.class('quota-limit-windows').children(
        popover
          .trigger({
            element: h.button.class('usage-trigger').attrs({
              type: 'button',
              'aria-label': windows
                .map((quota) => `${quotaLimitName(quota.window)} ${quota.usedPercent}%`)
                .join(', '),
            }),
            openOnHover: true,
            delay: 150,
          })
          .children(
            ...windows.map((quota) =>
              usageMeter(h, quotaLimitName(quota.window), quota.usedPercent),
            ),
          ),
        popover
          .portal(h.div.class('usage-portal'))
          ?.children(
            popover
              .positioner(h.div.class('usage-positioner'))
              .children(
                popover
                  .popup(h.div.class('menu quota-limit-resets'))
                  .children(
                    popover.title(h.h2.class('visually-hidden')).children('Limit resets'),
                    h.dl.children(...windows.map((quota) => windowReset(h, quota, now))),
                  ),
              ),
          ),
      ),
  })
