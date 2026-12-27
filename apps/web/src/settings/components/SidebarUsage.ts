import type { Html } from 'effect/ui/html'
import { Popover } from 'effect/ui/kit'

import { buttonClass } from '#components/Button'
import { icon, providerIcon } from '#components/Icon'

import { usageLevel, usageRing } from '../../workspace/components/UsageMeter.ts'
import { quotaResetDetail } from '../quota-window.ts'
import { pinnedAccounts } from '../usage-preferences.ts'
import type { PinnedAccount, UsageCards } from '../usage-preferences.ts'
import { usageTrack } from './UsageCards.ts'

type Reading = UsageCards['cards'][number]['windows'][number]

type SidebarUsage = {
  readonly data: UsageCards
  readonly now: number | null
  readonly percentages: boolean
  readonly hovered: string | null
}

type SidebarUsageActions<M> = {
  readonly hovered: (id: string) => M
  readonly left: M
  readonly opened: M
}

const accountLevel = ({ tightest }: PinnedAccount) =>
  tightest.quota.usedPercent >= 100 ? 'limit' : (usageLevel(tightest.quota.usedPercent) ?? 'normal')

const accountLabel = ({ card, pins }: PinnedAccount) =>
  `Usage: ${card.heading} · ${pins.map(({ name, value }) => `${name} · ${value}`).join(', ')}`

const accountRing = <M>(h: Html.H<M>, account: PinnedAccount, percentages: boolean) => {
  const { card, tightest } = account

  return [
    h.span
      .class('sidebar-account-ring')
      .attr('aria-hidden', 'true')
      .children(
        h.span
          .class('sidebar-account-arc')
          .attr('data-numbered', card.number === undefined ? undefined : '')
          .children(usageRing(h, tightest.percent, accountLevel(account))),
        providerIcon(h, card.provider),
        card.number !== undefined &&
          h.span.class('sidebar-account-number').children(card.number.replace('#', '')),
      ),
    percentages && h.span.class('sidebar-account-percent').children(`${tightest.percent}%`),
  ]
}

const accountWindow = <M>(h: Html.H<M>, window: Reading, now: number | null) =>
  h.div
    .key(window.id)
    .class('usage-gauge')
    .children(
      h.div.class('usage-gauge-reading').children(h.span(window.name), h.span(window.value)),
      h.div
        .class('quota')
        .attr('data-limit', window.quota.usedPercent >= 100 ? '' : undefined)
        .children(usageTrack(h, window, `${window.name} · ${window.value}`)),
      h.div
        .class('usage-timing')
        .children(
          h.span(quotaResetDetail(window.quota.resetsAt, now)),
          window.pace &&
            h.span
              .class('usage-pace')
              .attr('data-pace', window.pace.status)
              .children(window.pace.status),
        ),
    )

const emptyUsage = <M>(h: Html.H<M>, opened: M) =>
  h.button
    .class(buttonClass({ variant: 'ghost', size: 'sm', iconOnly: true }))
    .attrs({ type: 'button', 'aria-label': 'Usage', title: 'Usage' })
    .on('click', opened)
    .children(icon(h, 'history'))

export const sidebarUsage = <M>(
  h: Html.H<M>,
  { data, now, percentages, hovered }: SidebarUsage,
  actions: SidebarUsageActions<M>,
) => {
  const accounts = pinnedAccounts(data).map((account) => ({
    ...account,
    id: `sidebar-account-${account.card.id}`,
  }))

  const cardOf = (trigger: string | null) => accounts.find(({ id }) => id === trigger)?.card

  return Popover(h, {
    key: 'sidebar-usage',
    props: {
      open: cardOf(hovered) !== undefined,
      triggerId: hovered,
      side: 'top',
      align: 'start',
      sideOffset: 6,
      collisionPadding: 8,
    },
    onEmit: {
      RequestedOpen: ({ reason, triggerId }) =>
        reason === 'trigger-press' || triggerId === null
          ? actions.opened
          : actions.hovered(triggerId),
      RequestedClose: ({ reason }) => (reason === 'trigger-press' ? actions.opened : actions.left),
      Settled: ({ open }) => (open ? undefined : actions.left),
    },
    view: (popover) => {
      const shown = cardOf(popover.triggerId)

      return h.div
        .class('sidebar-accounts')
        .attr('data-percentages', percentages ? '' : undefined)
        .children(
          accounts.length === 0 && emptyUsage(h, actions.opened),
          accounts.map((account) =>
            popover
              .trigger({
                element: h.button
                  .key(account.card.id)
                  .class('sidebar-account')
                  .attrs({
                    id: account.id,
                    type: 'button',
                    'aria-label': accountLabel(account),
                    'data-level': accountLevel(account),
                  }),
                openOnHover: true,
                delay: 150,
              })
              .children(accountRing(h, account, percentages)),
          ),
          popover
            .portal(h.div.class('usage-portal'))
            ?.children(
              popover
                .positioner(h.div.class('usage-positioner'))
                .children(
                  popover
                    .popup(h.div.class('menu sidebar-card'))
                    .children(
                      shown && [
                        h.div
                          .class('sidebar-card-heading')
                          .children(
                            providerIcon(h, shown.provider),
                            popover.title(h.h2).children(shown.heading),
                            h.span.class('sidebar-card-detail truncate').children(shown.label),
                          ),
                        ...shown.windows.map((window) => accountWindow(h, window, now)),
                      ],
                    ),
                ),
            ),
        )
    },
  })
}
