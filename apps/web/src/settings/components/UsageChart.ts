import type { ProviderName } from '@harness/contracts/provider-account'
import { Number as Num } from 'effect'
import type { Html } from 'effect/ui/html'

import { providerIcon } from '#components/Icon'

import { slotLabel } from '../usage-period.ts'
import type { UsagePeriod } from '../usage-period.ts'
import { amountTicks, plotHeights } from '../usage-plot.ts'
import type { UsageScale } from '../usage-plot.ts'
import { usageAmount, usagePercent } from '../usage-totals.ts'
import type { UsageMetric } from '../usage-totals.ts'
import { FollowUsagePointer, usagePlot } from './UsagePlot.ts'

type ChartData = {
  readonly providers: ReadonlyArray<ProviderName>
  readonly columns: ReadonlyArray<ReadonlyArray<number>>
  readonly starts: ReadonlyArray<number>
  readonly period: UsagePeriod
  readonly metric: UsageMetric
  readonly scale: UsageScale
  readonly highlighted: ProviderName | null
  readonly hovered: number | null
}

export const providerInk = (provider: ProviderName) => `usage-ink-${provider.toLowerCase()}`

const wholePercent = (value: number) => `${Math.round(value * 100)}%`

const tooltip = <M>(
  h: Html.H<M>,
  { providers, columns, starts, period, metric, hovered }: ChartData,
) => {
  const column = hovered === null ? undefined : columns[hovered]
  const start = hovered === null ? undefined : starts[hovered]

  if (hovered === null || column === undefined || start === undefined) {
    return undefined
  }

  const whole = Num.sumAll(column)

  return h.div
    .key('tooltip')
    .class('usage-tooltip')
    .attrs({
      'data-side': hovered * 2 >= columns.length ? 'left' : 'right',
      'aria-hidden': 'true',
    })
    .children(
      h.strong.children(slotLabel(period, start)),
      providers.map((provider, index) => {
        const value = column[index] ?? 0

        return h.div
          .key(provider)
          .class('usage-tooltip-row')
          .children(
            providerIcon(h, provider),
            h.span.children(provider),
            h.span.class('usage-figure').children(usageAmount(value, metric)),
            providers.length > 1 &&
              h.span
                .class('usage-tooltip-share')
                .children(whole > 0 ? wholePercent(value / whole) : '-'),
          )
      }),
      h.div
        .class('usage-tooltip-row usage-tooltip-total')
        .children(
          h.span.children('Total'),
          h.span.class('usage-figure').children(usageAmount(whole, metric)),
          providers.length > 1 && h.span.class('usage-tooltip-share'),
        ),
    )
}

const dataTable = <M>(h: Html.H<M>, { providers, columns, starts, period, metric }: ChartData) =>
  h.table.class('visually-hidden').children(
    h.caption.children(`${metric} by provider`),
    h.thead.children(
      h.tr.children(
        h.th.attr('scope', 'col').children('Date'),
        providers.map((provider) => h.th.key(provider).attr('scope', 'col').children(provider)),
      ),
    ),
    h.tbody.children(
      columns.map((column, slot) =>
        h.tr.key(String(slot)).children(
          h.th.attr('scope', 'row').children(slotLabel(period, starts[slot] ?? 0)),
          providers.map((provider, index) =>
            h.td.key(provider).children(usageAmount(column[index] ?? 0, metric)),
          ),
        ),
      ),
    ),
  )

const shareTicks = [0, 0.25, 0.5, 0.75, 1]

const axisTicks = <M>(h: Html.H<M>, { starts, period }: ChartData) => {
  const every = starts.length <= 7 ? 1 : Math.ceil(starts.length / 6)

  return h.div
    .class('usage-ticks')
    .attr('aria-hidden', 'true')
    .children(
      starts.map((start, slot) => {
        const step = (starts.length - 1 - slot) / every

        return h.span
          .key(String(slot))
          .children(
            Number.isInteger(step) &&
              h.span
                .attr('data-minor', step % 2 === 1 ? '' : undefined)
                .children(slotLabel(period, start)),
          )
      }),
    )
}

const focus = ({ hovered, columns }: ChartData) => ({
  '--usage-from': `${((hovered ?? 0) / columns.length) * 100}%`,
  '--usage-to': `${(((hovered ?? columns.length - 1) + 1) / columns.length) * 100}%`,
})

export const usageChart = <M>(
  h: Html.H<M>,
  data: ChartData,
  { hovered, left }: { readonly hovered: (slot: number) => M; readonly left: M },
) => {
  const { providers, columns, metric, scale, highlighted } = data
  const peak = Math.max(0, ...columns.map(Num.sumAll))
  const ticks = scale === 'Share' ? shareTicks : amountTicks(peak, metric === 'Tokens' ? 1 : 0.01)
  const label = scale === 'Share' ? usagePercent : (value: number) => usageAmount(value, metric)

  return h.div.class('usage-chart').children(
    h.div
      .class('usage-axis')
      .attr('aria-hidden', 'true')
      .children(
        h.div
          .class('usage-axis-ticks')
          .children(
            ticks
              .toReversed()
              .map((tick) => h.span.key(String(tick)).children(tick === 0 ? '0' : label(tick))),
          ),
      ),
    h.div
      .class('usage-stage')
      .on('pointerleave', left)
      .onMount(FollowUsagePointer({ variables: focus(data) }))
      .children(
        h.div
          .key('area')
          .class('usage-area')
          .children(
            h.div
              .key('grid')
              .class('usage-grid')
              .children(ticks.map((tick) => h.i.key(String(tick)))),
            usagePlot(
              h,
              {
                heights: plotHeights(columns, scale, ticks.at(-1) ?? 0),
                strengths: providers.map((provider) =>
                  highlighted === null || highlighted === provider ? 1 : 0.16,
                ),
              },
              providers.map(providerInk),
            ),
          ),
        h.div
          .key('slots')
          .class('usage-slots')
          .attr('aria-hidden', 'true')
          .children(
            columns.map((_, slot) =>
              h.div.key(String(slot)).class('usage-slot').on('pointerenter', hovered(slot)),
            ),
          ),
        tooltip(h, data),
      ),
    axisTicks(h, data),
    dataTable(h, data),
  )
}
