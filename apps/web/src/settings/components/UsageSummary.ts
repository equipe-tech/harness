import type { ProviderName } from '@harness/contracts/provider-account'
import type { Html } from 'effect/ui/html'

import { providerIcon } from '#components/Icon'

import { counted } from '../../workspace/count-label.ts'
import { usageAmount, usagePercent } from '../usage-totals.ts'
import type { UsageKind, UsageMetric, UsageSummary } from '../usage-totals.ts'
import { quotaTicks } from './QuotaMeter.ts'
import { providerInk } from './UsageChart.ts'

type SummaryActions<M> = {
  readonly pointed: (provider: ProviderName) => M
  readonly left: M
  readonly pinned: (provider: ProviderName) => M
}

type Highlight = { readonly pinned: ProviderName | null; readonly highlighted: ProviderName | null }

export const usageStats = <M>(
  h: Html.H<M>,
  { total, sessions, cached, providers }: UsageSummary,
  metric: UsageMetric,
  { pinned, highlighted }: Highlight,
  actions: SummaryActions<M>,
) =>
  h.div.class('usage-stats').children(
    h.div
      .class('usage-stat')
      .children(
        h.span
          .class('usage-stat-name')
          .children(metric === 'Cost' ? 'Estimated at API prices' : 'All tokens'),
        h.strong.children(usageAmount(total, metric)),
        h.span
          .class('usage-stat-note')
          .children(`${counted(sessions, 'session')} · ${usagePercent(cached)} from cache`),
      ),
    providers.map(({ provider, value, share, sessions: count }) =>
      h.button
        .key(provider)
        .class('usage-stat')
        .attrs({
          type: 'button',
          'aria-pressed': `${pinned === provider}`,
          'data-dimmed': highlighted !== null && highlighted !== provider ? '' : undefined,
        })
        .disabled(providers.length < 2)
        .on('click', actions.pinned(provider))
        .on('pointerenter', actions.pointed(provider))
        .on('pointerleave', actions.left)
        .on('focus', actions.pointed(provider))
        .on('blur', actions.left)
        .children(
          h.span.class('usage-stat-name').children(providerIcon(h, provider), provider),
          h.strong.children(usageAmount(value, metric)),
          h.span
            .class('usage-stat-note', providerInk(provider))
            .children(
              quotaTicks(h, share * 100),
              h.span.children(`${usagePercent(share)} · ${counted(count, 'session')}`),
            ),
        ),
    ),
  )

export const usageKindPanel = <M>(
  h: Html.H<M>,
  kinds: ReadonlyArray<UsageKind>,
  metric: UsageMetric,
  note?: string,
) => {
  const id = `usage-${metric.toLowerCase()}-kinds`

  return h.section
    .key(id)
    .class('settings-section')
    .attr('aria-labelledby', id)
    .children(
      h.h2.class('settings-section-title').attr('id', id).children(`${metric} by type`),
      h.div.class('settings-rows usage-panel usage-kinds').children(
        h.div
          .class('usage-kind-bar')
          .attr('aria-hidden', 'true')
          .children(
            kinds.flatMap(({ kind, share }) =>
              share > 0
                ? [h.svg.key(kind).attrs({ width: `${share * 100}%`, 'data-kind': kind })]
                : [],
            ),
          ),
        h.ul.children(
          kinds.map(({ kind, label, value, share }) =>
            h.li
              .key(kind)
              .children(
                h.span.class('usage-key').attr('data-kind', kind),
                h.span.children(label),
                h.span.class('usage-kind-share').children(usagePercent(share)),
                h.span.class('usage-figure').children(usageAmount(value, metric)),
              ),
          ),
        ),
        note !== undefined && h.p.class('settings-row-detail').children(note),
      ),
    )
}
