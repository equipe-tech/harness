import { ProviderName } from '@harness/contracts/provider-account'
import type { UsageReport } from '@harness/contracts/usage-report'
import { Layer, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Component, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'
import { makeSelect } from 'effect/ui/kit'

import { GetUsageReport } from '../../queries/GetUsageReport.ts'
import { WorkspaceClient } from '../../workspace/services/WorkspaceClient.ts'
import {
  periodItems,
  periodRange,
  periodRequest,
  slotLabel,
  slotName,
  UsagePeriod,
} from '../usage-period.ts'
import { columnTotal, UsageScale } from '../usage-plot.ts'
import {
  originReport,
  unpricedModels,
  usageBreakdown,
  usageColumns,
  usageCount,
  UsageGrouping,
  usageKinds,
  UsageMetric,
  UsageOrigin,
  usageSummary,
} from '../usage-totals.ts'
import type { UsageSummary } from '../usage-totals.ts'
import { segments } from './Segments.ts'
import { settingsSelect } from './SettingsSelect.ts'
import { usageGroupTable, usageTimeTable } from './UsageBreakdown.ts'
import { usageChart } from './UsageChart.ts'
import { usageKindPanel, usageStats } from './UsageSummary.ts'

const UsageMenu = Schema.Literals(['Origin', 'Period'])

const UsageHistoryModel = Schema.Struct({
  period: UsagePeriod,
  origin: UsageOrigin,
  menu: Schema.NullOr(UsageMenu),
  scale: UsageScale,
  grouping: UsageGrouping,
  expanded: Schema.Boolean,
  hovered: Schema.NullOr(Schema.Number),
  pointed: Schema.NullOr(ProviderName),
  pinned: Schema.NullOr(ProviderName),
})

type Model = typeof UsageHistoryModel.Type

const UsageHistoryMessage = UiSchema.TaggedEnum({
  ChangedMenu: { menu: Schema.NullOr(UsageMenu) },
  PickedPeriod: { period: UsagePeriod },
  PickedOrigin: { origin: UsageOrigin },
  PickedScale: { scale: UsageScale },
  PickedGrouping: { grouping: UsageGrouping },
  ToggledRows: {},
  HoveredSlot: { slot: Schema.Number },
  LeftChart: {},
  PointedProvider: { provider: ProviderName },
  LeftProvider: {},
  ToggledProvider: { provider: ProviderName },
})

type Message = typeof UsageHistoryMessage.Type

type H = Html.H<Message>

const PeriodSelect = makeSelect({ value: UsagePeriod })

const OriginSelect = makeSelect({ value: UsageOrigin })

const originItems = [
  { value: 'All', label: 'All sources' },
  { value: 'Harness', label: 'Harness' },
  { value: 'Other apps', label: 'Other apps' },
] as const

const scaleSwitch = segments(UsageScale, 'Chart scale', (scale): Message =>
  UsageHistoryMessage.PickedScale({ scale }),
)

const groupingSwitch = segments(UsageGrouping, 'Group by', (grouping): Message =>
  UsageHistoryMessage.PickedGrouping({ grouping }),
)

const changedMenu = (menu: typeof UsageMenu.Type) => (open: boolean) =>
  UsageHistoryMessage.ChangedMenu({ menu: open ? menu : null })

const controls = (h: H, model: Model, range: string | undefined) =>
  h.div.class('usage-controls').children(
    h.span.class('visually-hidden').attr('id', 'usage-origin').children('Source'),
    settingsSelect(h, OriginSelect, {
      key: 'usage-origin-choice',
      labelledBy: 'usage-origin',
      open: model.menu === 'Origin',
      value: model.origin,
      items: originItems,
      picked: (origin) => UsageHistoryMessage.PickedOrigin({ origin }),
      changedOpen: changedMenu('Origin'),
    }),
    h.span.class('visually-hidden').attr('id', 'usage-period').children('Period'),
    settingsSelect(h, PeriodSelect, {
      key: 'usage-period-choice',
      labelledBy: 'usage-period',
      open: model.menu === 'Period',
      value: model.period,
      items: periodItems,
      detail: h.span.class('usage-range').children(range),
      picked: (period) => UsageHistoryMessage.PickedPeriod({ period }),
      changedOpen: changedMenu('Period'),
    }),
  )

const status = (h: H, text: string) =>
  h.p.class('settings-status').attr('role', 'status').children(text)

type ReportView = {
  readonly model: Model
  readonly metric: UsageMetric
  readonly starts: ReadonlyArray<number>
  readonly now: number
  readonly report: UsageReport
  readonly summary: UsageSummary
}

const chart = (h: H, { model, metric, starts, report, summary }: ReportView) => {
  const providers = summary.providers.map(({ provider }) => provider)
  const scale = providers.length > 1 ? model.scale : 'Amount'
  const unit = slotName(model.period).toLowerCase()
  const front = model.pinned ?? model.pointed

  const highlighted =
    providers.length > 1 && front !== null && providers.includes(front) ? front : null

  return h.section
    .class('settings-rows usage-panel')
    .attr('aria-label', 'Usage by provider')
    .children(
      usageStats(
        h,
        summary,
        metric,
        { pinned: model.pinned, highlighted },
        {
          pointed: (provider) => UsageHistoryMessage.PointedProvider({ provider }),
          left: UsageHistoryMessage.LeftProvider(),
          pinned: (provider) => UsageHistoryMessage.ToggledProvider({ provider }),
        },
      ),
      h.div.class('usage-chart-section').children(
        h.div
          .class('usage-chart-header')
          .children(
            h.h2.children(`${metric} by ${unit}`),
            providers.length > 1 && scaleSwitch(h, scale),
          ),
        usageChart(
          h,
          {
            providers,
            columns: usageColumns(report.entries, starts.length, providers, metric),
            starts,
            period: model.period,
            metric,
            scale,
            highlighted,
            hovered: model.hovered,
          },
          {
            hovered: (slot) => UsageHistoryMessage.HoveredSlot({ slot }),
            left: UsageHistoryMessage.LeftChart(),
          },
        ),
      ),
    )
}

const timeRows = ({ model, metric, starts, now, report, summary }: ReportView) => {
  const providers = summary.providers.map(({ provider }) => provider)
  const columns = usageColumns(report.entries, starts.length, providers, metric)

  const others = usageColumns(
    report.entries,
    starts.length,
    providers,
    metric === 'Tokens' ? 'Cost' : 'Tokens',
  )

  return starts
    .map((start, slot) => {
      const values = columns[slot] ?? []

      return {
        start,
        label: slotLabel(model.period, start),
        values,
        total: columnTotal(values),
        other: columnTotal(others[slot] ?? []),
      }
    })
    .filter(({ start }) => start <= now)
    .toReversed()
}

const breakdown = (h: H, view: ReportView) => {
  const { model, metric, report, summary } = view
  const unit = slotName(model.period)
  const { grouping } = model

  return h.section
    .class('settings-section')
    .attr('aria-labelledby', 'usage-breakdown')
    .children(
      h.div
        .class('settings-section-header')
        .children(
          h.h2.class('settings-section-title').attr('id', 'usage-breakdown').children('Breakdown'),
          groupingSwitch(h, grouping, { Time: unit }),
        ),
      grouping === 'Time'
        ? usageTimeTable(
            h,
            unit,
            timeRows(view),
            summary.providers.map(({ provider }) => provider),
            metric,
          )
        : usageGroupTable(h, grouping, usageBreakdown(report.entries, grouping, metric), metric, {
            expanded: model.expanded,
            toggled: UsageHistoryMessage.ToggledRows(),
          }),
    )
}

const costRow = (h: H, { entries, pricedAt }: UsageReport) => {
  const missing = unpricedModels(entries)

  return pricedAt === null
    ? status(h, 'Model prices are unavailable. Costs appear after the next update.')
    : usageKindPanel(
        h,
        usageKinds(entries, 'Cost'),
        'Cost',
        missing.length > 0
          ? `Not in the total: ${missing.join(', ')}. No public price.`
          : undefined,
      )
}

const report = (h: H, view: ReportView) => {
  const { entries } = view.report

  return [
    chart(h, view),
    h.div
      .class('usage-kind-rows')
      .children(
        usageKindPanel(h, usageKinds(entries, 'Tokens'), 'Tokens'),
        costRow(h, view.report),
      ),
    breakdown(h, view),
  ]
}

export const UsageHistory = Html.component({
  name: 'UsageHistory',
  props: Schema.Struct({ now: Schema.NullOr(Schema.Number), metric: UsageMetric }),
  model: UsageHistoryModel,
  message: UsageHistoryMessage,
  queries: {
    report: {
      query: GetUsageReport,
      args: ({ props, model }) =>
        props.now === null ? undefined : periodRequest(model.period, props.now),
      dropPrevious: true,
    },
  },
})
  .make({
    init: () => ({
      period: 'Month',
      origin: 'All',
      menu: null,
      scale: 'Amount',
      grouping: 'Model',
      expanded: false,
      hovered: null,
      pointed: null,
      pinned: null,
    }),
    update: {
      ChangedMenu: ($, { menu }) => $.evolve({ menu }),
      PickedPeriod: ($, { period }) => $.evolve({ period, menu: null, hovered: null }),
      PickedOrigin: ($, { origin }) => $.evolve({ origin, menu: null }),
      PickedScale: ($, { scale }) => $.evolve({ scale }),
      PickedGrouping: ($, { grouping }) => $.evolve({ grouping, expanded: false }),
      ToggledRows: ($) => $.evolve({ expanded: !$.model.expanded }),
      HoveredSlot: ($, { slot }) => $.evolve({ hovered: slot }),
      LeftChart: ($) => $.evolve({ hovered: null }),
      PointedProvider: ($, { provider }) => $.evolve({ pointed: provider }),
      LeftProvider: ($) => $.evolve({ pointed: null }),
      ToggledProvider: ($, { provider }) =>
        $.evolve({ pointed: null, pinned: $.model.pinned === provider ? null : provider }),
    },
    view: (h, model) => {
      const { now, metric } = h.props
      const result = h.queries.report
      const request = now === null ? undefined : periodRequest(model.period, now)

      const loaded = () => {
        if (now === null || request === undefined || !AsyncResult.isSuccess(result)) {
          return AsyncResult.isFailure(result)
            ? h.p
                .class('settings-status')
                .attr('role', 'alert')
                .children('Could not load usage. Harness tries again in a minute.')
            : status(h, 'Loading usage…')
        }

        const chosen = originReport(result.value, model.origin)
        const { indexing } = result.value

        return [
          indexing &&
            status(
              h,
              `Reading history: ${usageCount(indexing.done)} of ${usageCount(indexing.total)}`,
            ),
          ...(chosen.entries.length === 0
            ? [!indexing && status(h, 'No usage in this period.')]
            : report(h, {
                model,
                metric,
                starts: request.starts,
                now,
                report: chosen,
                summary: usageSummary(chosen, metric),
              })),
        ]
      }

      return h.div
        .class('usage-history')
        .children(
          controls(h, model, request && periodRange(model.period, request)),
          h.div.class('usage-body').children(loaded()),
        )
    },
  })
  .pipe(Component.provide(GetUsageReport.layer.pipe(Layer.provide(WorkspaceClient.layer))))
