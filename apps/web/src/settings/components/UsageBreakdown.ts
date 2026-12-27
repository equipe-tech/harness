import type { ProviderName } from '@harness/contracts/provider-account'
import type { Html } from 'effect/ui/html'

import { icon, providerIcon } from '#components/Icon'

import { usageAmount, usagePercent } from '../usage-totals.ts'
import type { UsageMetric, UsageRow } from '../usage-totals.ts'
import { quotaTicks } from './QuotaMeter.ts'

const shareCell = <M>(h: Html.H<M>, { share, provider }: UsageRow) =>
  h.div
    .class('usage-share', provider ? `usage-ink-${provider.toLowerCase()}` : 'usage-ink-total')
    .children(quotaTicks(h, share * 100), h.span.children(usagePercent(share)))

const groupRow = <M>(h: Html.H<M>, row: UsageRow, metric: UsageMetric) => {
  const { id, name, detail, provider, tokens, cost } = row

  return h.tr
    .key(id)
    .children(
      h.th
        .attrs({ scope: 'row', title: detail ?? name })
        .children(
          h.span
            .class('usage-name')
            .children(
              provider && providerIcon(h, provider),
              h.span.class('truncate').children(name ?? 'Unknown project'),
            ),
        ),
      h.td.children(metric === 'Cost' && cost === undefined ? undefined : shareCell(h, row)),
      h.td
        .attr('data-metric', metric === 'Cost' ? '' : undefined)
        .children(
          cost === undefined
            ? h.span.class('usage-unpriced').children('No price')
            : usageAmount(cost, 'Cost'),
        ),
      h.td
        .attr('data-metric', metric === 'Tokens' ? '' : undefined)
        .children(usageAmount(tokens, 'Tokens')),
    )
}

export const usageGroupTable = <M>(
  h: Html.H<M>,
  heading: string,
  rows: ReadonlyArray<UsageRow>,
  metric: UsageMetric,
  { expanded, toggled }: { readonly expanded: boolean; readonly toggled: M },
) => {
  const minor = rows.filter((row) => row.minor)
  const folds = minor.length > 2 && minor.length < rows.length
  const shown = folds && !expanded ? rows.filter((row) => !row.minor) : rows

  return h.div
    .key('groups')
    .class('settings-rows usage-panel usage-table-panel')
    .children(
      h.table
        .class('usage-table')
        .attr('data-grouped', '')
        .children(
          h.thead.children(
            h.tr.children(
              [heading, 'Share', 'Cost', 'Tokens'].map((column) =>
                h.th
                  .key(column)
                  .attrs({ scope: 'col', 'data-metric': column === metric ? '' : undefined })
                  .children(column),
              ),
            ),
          ),
          h.tbody.children(shown.map((row) => groupRow(h, row, metric))),
        ),
      folds &&
        h.button
          .class('usage-more')
          .attrs({ type: 'button', 'aria-expanded': `${expanded}` })
          .on('click', toggled)
          .children(
            icon(h, expanded ? 'chevronUp' : 'chevronDown'),
            expanded ? 'Show less' : `Show ${minor.length} more`,
          ),
    )
}

type UsageTimeRow = {
  readonly start: number
  readonly label: string
  readonly values: ReadonlyArray<number>
  readonly total: number
  readonly other: number
}

export const usageTimeTable = <M>(
  h: Html.H<M>,
  heading: string,
  rows: ReadonlyArray<UsageTimeRow>,
  providers: ReadonlyArray<ProviderName>,
  metric: UsageMetric,
) => {
  const other = metric === 'Tokens' ? 'Cost' : 'Tokens'

  return h.div
    .key('time')
    .class('settings-rows usage-panel usage-table-panel')
    .children(
      h.table.class('usage-table').children(
        h.thead.children(
          h.tr.children(
            [heading, ...providers, 'Total', other].map((column) =>
              h.th.key(column).attr('scope', 'col').children(column),
            ),
          ),
        ),
        h.tbody.children(
          rows.map(({ start, label, values, total, other: second }) =>
            h.tr.key(String(start)).children(
              h.th.attr('scope', 'row').children(label),
              values.map((value, index) =>
                h.td.key(providers[index] ?? '').children(usageAmount(value, metric)),
              ),
              h.td.attr('data-metric', '').children(usageAmount(total, metric)),
              h.td.children(usageAmount(second, other)),
            ),
          ),
        ),
      ),
    )
}
