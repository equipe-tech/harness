import { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'
import { UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'
import { Popover } from 'effect/ui/kit'

import { quotaResetTitle, quotaWindowLabel } from '../../settings/quota-window.ts'
import { hasOpenRun } from '../thread-summary.ts'
import { cacheShare, tokenCount, usageLevel, usageRing } from './UsageMeter.ts'

const ThreadUsageMessage = UiSchema.TaggedEnum({ ChangedOpen: { open: Schema.Boolean } })

const ThreadUsageProps = Schema.Struct({
  running: Schema.Boolean,
  runUsage: ThreadDetail.fields.runUsage,
  meters: Schema.requiredKey(ThreadDetail.fields.meters),
})

type Gauge = {
  readonly label: string
  readonly value: string
  readonly percent: number
  readonly note?: string | undefined
}

const usageGauge = <M>(h: Html.H<M>, { label, value, percent, note }: Gauge) =>
  h.div
    .key(label)
    .class('usage-gauge')
    .attr('data-level', usageLevel(percent))
    .children(
      h.div.class('usage-gauge-reading').children(h.span(label), h.span(value)),
      h.meter.attrs({ min: '0', max: '100', value: String(percent), 'aria-label': label }),
      note && h.p(note),
    )

const meterDetails = <M>(
  h: Html.H<M>,
  { context, contextSize, quota }: (typeof ThreadUsageProps.Type)['meters'],
) => [
  context !== undefined &&
    usageGauge(h, {
      label: 'Context',
      value: contextSize
        ? `${tokenCount(contextSize.tokens)} / ${tokenCount(contextSize.window)}`
        : `${context}%`,
      percent: context,
    }),
  quota &&
    usageGauge(h, {
      label: `Quota · ${quotaWindowLabel(quota.window)}`,
      value: `${quota.usedPercent}% used`,
      percent: quota.usedPercent,
      note: quotaResetTitle(quota.resetsAt),
    }),
]

const tokenDetails = <M>(h: Html.H<M>, runUsage: NonNullable<ThreadDetail['runUsage']>) => {
  if (!('inputTokens' in runUsage)) {
    return []
  }

  const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, tokensPerSecond } = runUsage
  const share = cacheShare(runUsage)

  return [
    h.dt('Input'),
    h.dd(tokenCount(inputTokens)),
    h.dt('Cache read'),
    h.dd(share ? `${tokenCount(cacheReadTokens)} · ${share}` : tokenCount(cacheReadTokens)),
    h.dt('Cache write'),
    h.dd(tokenCount(cacheWriteTokens)),
    h.dt('Output'),
    h.dd(tokenCount(outputTokens)),
    tokensPerSecond !== undefined && [h.dt('Generation'), h.dd(`${tokensPerSecond} t/s`)],
  ]
}

const details = <M>(h: Html.H<M>, { runUsage, running }: typeof ThreadUsageProps.Type) => {
  if (!runUsage) {
    return []
  }

  return [
    h.h3(running ? 'Current run' : 'Last run'),
    h.dl
      .class('usage-facts')
      .children(
        ...tokenDetails(h, runUsage),
        runUsage.timeToFirstTokenMs !== undefined && [
          h.dt('First token'),
          h.dd(`${runUsage.timeToFirstTokenMs}ms`),
        ],
      ),
  ]
}

const ThreadUsage = Html.component({
  name: 'ThreadUsage',
  props: ThreadUsageProps,
  model: Schema.Struct({ open: Schema.Boolean }),
  message: ThreadUsageMessage,
}).make({
  init: () => ({ open: false }),
  update: { ChangedOpen: ($, { open }) => $.evolve({ open }) },
  view: (h, { open }) => {
    const { context, quota } = h.props.meters
    const hasMeters = context !== undefined || quota !== undefined

    return Popover(h, {
      props: { open, side: 'bottom', align: 'end', sideOffset: 6, collisionPadding: 8 },
      onEmit: {
        RequestedOpen: () => ThreadUsageMessage.ChangedOpen({ open: true }),
        RequestedClose: () => ThreadUsageMessage.ChangedOpen({ open: false }),
        Settled: () => undefined,
      },
      view: (popover) =>
        h.div.class('thread-usage').children(
          popover
            .trigger({
              element: h.button.class('usage-trigger').attr('type', 'button'),
              openOnHover: true,
              delay: 150,
            })
            .children(
              ...(context === undefined
                ? ['Usage']
                : [
                    usageRing(h, context),
                    h.span.class('visually-hidden').children('Context '),
                    h.span.class('usage-percent').children(`${context}%`),
                  ]),
            ),
          popover
            .portal(h.div.class('usage-portal'))
            ?.children(
              popover
                .positioner(h.div.class('usage-positioner'))
                .children(
                  popover
                    .popup(h.div.class('menu usage-details'))
                    .children(
                      popover.title(h.h2).children('Usage'),
                      ...meterDetails(h, h.props.meters),
                      hasMeters && h.props.runUsage && h.div.class('menu-divider'),
                      ...details(h, h.props),
                    ),
                ),
            ),
        ),
    })
  },
})

export const threadUsage = <M>(h: Html.H<M>, thread: ThreadDetail) => {
  const { id, meters, runUsage } = thread

  if (meters?.context === undefined && meters?.quota === undefined && runUsage === undefined) {
    return undefined
  }

  return ThreadUsage(h, {
    key: `usage-${id}`,
    props: {
      ...(runUsage && { runUsage }),
      meters: meters ?? {},
      running: hasOpenRun(thread),
    },
  })
}
