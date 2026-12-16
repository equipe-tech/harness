import type { Html } from 'effect/ui/html'
import { SortableList } from 'effect/ui/kit'

import { buttonClass } from '#components/Button'
import { icon, providerIcon } from '#components/Icon'

import { accountOrigin } from '../provider-diagnostics.ts'
import { quotaResetDetail, quotaResetTitle, quotaTime } from '../quota-window.ts'
import type { UsageCards } from '../usage-preferences.ts'
import { quotaBar } from './QuotaMeter.ts'
import { reorderStatus } from './ReorderStatus.ts'

type Card = UsageCards['cards'][number]

type Reading = Card['windows'][number]

const paceHint = ({ pace }: Reading) =>
  pace && `${pace.status}. The line marks even usage (${pace.target}% of the bar).`

const paceSummary = ({ pace }: Pick<Reading, 'pace'>) =>
  pace &&
  (pace.status === 'Limit reached' ? pace.status : `${pace.status} · ${pace.target}% target`)

const usageTrack = <M>(h: Html.H<M>, reading: Reading, label: string) => {
  const { percent, pace } = reading
  const hint = paceHint(reading)

  return h.span
    .class('usage-track')
    .attr('title', hint ?? undefined)
    .children(
      quotaBar(h, percent, hint ? `${label}. ${hint}` : label),
      pace &&
        h.svg
          .class('usage-marker')
          .attr('aria-hidden', 'true')
          .children(h.rect.attrs({ x: `${pace.target}%`, width: '2', height: '100%', rx: '1' })),
    )
}

const timing = <M>(h: Html.H<M>, { quota, pace }: Reading, now: number | null) =>
  h.div
    .class('usage-timing settings-row-detail')
    .children(
      h.span
        .attr('title', quotaResetTitle(quota.resetsAt))
        .children(quotaResetDetail(quota.resetsAt, now)),
      pace &&
        h.span.class('usage-pace').attr('data-pace', pace.status).children(paceSummary({ pace })),
      pace &&
        pace.limitAt !== null &&
        h.span
          .class('usage-forecast')
          .children(`Estimated limit: ${quotaTime(pace.limitAt)} at this pace`),
    )

type CardActions<M> = {
  readonly toggled: (id: string) => M
  readonly reordered: (ids: ReadonlyArray<string>, from: number, to: number) => M
}

const windowRow = <M>(
  h: Html.H<M>,
  owner: string,
  window: Reading,
  now: number | null,
  pinned: boolean,
  toggle: M,
) => {
  const { id, name, quota, value } = window
  const label = `${owner} · ${name}`
  const action = pinned ? 'Unpin' : 'Pin'

  return h.li
    .key(id)
    .class('usage-row')
    .children(
      h.div.class('usage-heading').children(
        h.span.class('settings-row-title').children(name),
        h.span.class('usage-amount').children(value),
        h.button
          .class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }), 'usage-pin')
          .attrs({
            type: 'button',
            'aria-pressed': `${pinned}`,
            'aria-label': `Pin ${label}`,
            title: `${action} ${name}`,
          })
          .on('click', toggle)
          .children(icon(h, 'pin')),
      ),
      h.div
        .class('quota')
        .attr('data-limit', quota.usedPercent >= 100 ? '' : undefined)
        .children(usageTrack(h, window, `${label} · ${value}`)),
      timing(h, window, now),
    )
}

export const usageList = <M>(
  h: Html.H<M>,
  { cards, selected }: UsageCards,
  now: number | null,
  actions: CardActions<M>,
) => {
  const ids = cards.map(({ id }) => id)

  return SortableList(h, {
    key: 'usage-accounts',
    props: { items: ids },
    onEmit: ({ from, to }) => actions.reordered(ids, from, to),
    view: (list) =>
      h.div.children(
        list.list(h.ul.class('picker-list usage-cards').attr('aria-label', 'Plan usage')).children(
          cards.map(
            ({ id, account, name, provider, heading, number, label, windows, unavailable }) =>
              list.item({ element: h.li.class('settings-rows usage-card'), id }).children(
                h.div.class('usage-heading').children(
                  ids.length > 1 &&
                    list
                      .handle({ element: h.button, id })
                      .class(
                        buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }),
                        'picker-handle',
                      )
                      .attrs({ 'aria-label': `Reorder ${name}`, title: 'Drag to reorder' })
                      .children(icon(h, 'grip')),
                  h.h3
                    .class('settings-section-title provider-title')
                    .attr('title', label)
                    .children(providerIcon(h, provider), heading),
                ),
                windows.length > 0
                  ? h.ul
                      .class('usage-windows')
                      .children(
                        windows.map((window) =>
                          windowRow(
                            h,
                            name,
                            window,
                            now,
                            selected.includes(window.id),
                            actions.toggled(window.id),
                          ),
                        ),
                      )
                  : h.p
                      .class('settings-row-detail')
                      .children(
                        unavailable ? 'Usage is unavailable right now' : 'No usage reported yet',
                      ),
                h.p
                  .class('account-origin')
                  .children(
                    [number && label, accountOrigin(account, now)].filter(Boolean).join(' · '),
                  ),
              ),
          ),
        ),
        list
          .status(h.div.class('visually-hidden'))
          .children(reorderStatus(list.announcement, cards)),
      ),
  })
}

const compactOverflow = (index: number) => (index >= 2 ? '' : undefined)

export const usageSummary = <M>(h: Html.H<M>, { cards, selected }: UsageCards) => {
  const pins = cards.flatMap((card) =>
    card.windows
      .filter(({ id }) => selected.includes(id))
      .map((window) => ({
        ...window,
        card,
        description: `${card.heading} · ${window.name} · ${window.value}`,
      })),
  )

  if (pins.length === 0) {
    return {
      label: 'Usage',
      content: [icon(h, 'history'), h.span.class('shortcut-label').children('Usage')],
    }
  }

  const shown = pins.length > 4 ? pins.slice(0, 3) : pins

  const accounts = Map.groupBy(
    shown.map((pin, index) => ({ ...pin, index })),
    ({ card }) => card,
  )

  return {
    label: `Usage: ${pins.map(({ description }) => description).join(', ')}`,
    content: h.span.class('usage-summary').children(
      [...accounts].map(([card, readings]) =>
        h.span
          .key(card.id)
          .class('usage-account')
          .attr('data-overflow', compactOverflow(readings[0]?.index ?? 0))
          .children(
            h.span
              .class('usage-source')
              .children(providerIcon(h, card.provider), card.number ?? false),
            readings.map((pin) =>
              h.span
                .key(pin.id)
                .class('usage-slot')
                .attr('data-overflow', compactOverflow(pin.index))
                .attr('title', [pin.description, paceSummary(pin)].filter(Boolean).join(' · '))
                .children(
                  h.span
                    .class('usage-reading')
                    .children(
                      quotaBar(h, pin.percent, pin.description),
                      h.span
                        .class('usage-value')
                        .children(
                          `${pin.percent}%`,
                          h.span.class('usage-period').children(` ${pin.short}`),
                        ),
                    ),
                ),
            ),
          ),
      ),
      pins.length > 2 &&
        h.span.class('usage-overflow usage-compact-count').children(`+${pins.length - 2}`),
      shown.length < pins.length &&
        h.span.class('usage-overflow usage-wide-count').children(`+${pins.length - shown.length}`),
    ),
  }
}
