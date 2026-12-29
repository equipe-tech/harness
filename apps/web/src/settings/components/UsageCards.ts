import type { Html } from 'effect/ui/html'
import { SortableList } from 'effect/ui/kit'

import { buttonClass } from '#components/Button'
import { describedHint } from '#components/ControlHint'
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

export const usageTrack = <M>(h: Html.H<M>, reading: Reading, label: string) => {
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

const limitMeter = <M>(h: Html.H<M>, reading: Reading, label: string) => {
  const { percent, pace } = reading
  const hint = paceHint(reading)

  return h.div
    .class('usage-limit-meter')
    .attr('title', hint ?? undefined)
    .children(
      h.div
        .class('visually-hidden')
        .children(quotaBar(h, percent, hint ? `${label}. ${hint}` : label)),
      h.svg
        .class('usage-limit-ticks')
        .attr('aria-hidden', 'true')
        .children(
          h.rect.attrs({ width: '100%', height: '100%' }),
          h.rect.attrs({ width: `${percent}%`, height: '100%', 'data-lit': '' }),
        ),
      pace &&
        h.svg
          .class('usage-limit-mark')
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
    )

const limitName = ({ name }: Pick<Reading, 'name'>) => name.replace(/ window$/u, ' limit')

const outlook = <M>(h: Html.H<M>, windows: ReadonlyArray<Reading>) => {
  const spent = windows.find(({ quota }) => quota.usedPercent >= 100)

  const next = windows
    .flatMap(({ name, pace }) =>
      pace === null || pace.limitAt === null
        ? []
        : [{ name: limitName({ name }), at: pace.limitAt }],
    )
    .toSorted((left, right) => left.at - right.at)[0]

  return spent
    ? h.span
        .class('usage-outlook')
        .attr('data-spent', '')
        .children(`${limitName(spent)} reached`)
    : next &&
        h.span
          .class('usage-outlook')
          .children(`${next.name} runs out ${quotaTime(next.at)} at this pace`)
}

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
  const { id, name, quota, value, percent } = window
  const label = `${owner} · ${name}`
  const action = pinned ? 'Unpin' : 'Pin'

  return h.li
    .key(id)
    .class('usage-limit')
    .attr('data-spent', quota.usedPercent >= 100 ? '' : undefined)
    .children(
      h.div.class('usage-limit-name').children(
        h.span.class('settings-row-title').children(name),
        h.button
          .class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }), 'usage-pin')
          .attrs({
            type: 'button',
            'aria-pressed': `${pinned}`,
            'aria-label': `Pin ${label}`,
            ...describedHint(`${action} ${name}`),
          })
          .on('click', toggle)
          .children(icon(h, 'pin')),
      ),
      h.div
        .class('usage-limit-reading')
        .children(limitMeter(h, window, `${label} · ${value}`), timing(h, window, now)),
      h.p
        .class('usage-limit-value')
        .children(
          h.strong.children(`${percent}%`),
          h.span.children(value.endsWith('used') ? 'used' : 'left'),
        ),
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
        list.list(h.ul.class('usage-accounts').attr('aria-label', 'Plan usage')).children(
          cards.map(
            ({ id, account, name, provider, heading, number, label, windows, unavailable }) =>
              list
                .item({
                  element: h.li.class('usage-account'),
                  id,
                })
                .children(
                  h.div.class('usage-account-header').children(
                    ids.length > 1 &&
                      list
                        .handle({ element: h.button, id })
                        .class(
                          buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }),
                          'picker-handle',
                        )
                        .attrs({
                          'aria-label': `Reorder ${name}`,
                          ...describedHint('Drag to reorder'),
                        })
                        .children(icon(h, 'grip')),
                    h.h3
                      .class('settings-section-title provider-title')
                      .attr('title', label)
                      .children(providerIcon(h, provider), heading),
                    h.p
                      .class('account-origin')
                      .children(
                        [number && label, accountOrigin(account, now)].filter(Boolean).join(' · '),
                      ),
                    outlook(h, windows),
                  ),
                  windows.length > 0
                    ? h.ul
                        .class('settings-rows usage-windows')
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
                ),
          ),
        ),
        list
          .status(h.div.class('visually-hidden'))
          .children(reorderStatus(list.announcement, cards)),
      ),
  })
}
