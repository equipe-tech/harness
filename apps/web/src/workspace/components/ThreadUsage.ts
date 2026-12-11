import { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'
import { UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'
import { Popover } from 'effect/ui/kit'

import { quotaResetTitle, quotaWindowLabel } from '../../settings/quota-window.ts'
import { cacheShare, tokenCount, usageMeter } from './UsageMeter.ts'

const ThreadUsageMessage = UiSchema.TaggedEnum({ ChangedOpen: { open: Schema.Boolean } })

const ThreadUsageProps = Schema.Struct({
  running: Schema.Boolean,
  runUsage: ThreadDetail.fields.runUsage,
  meters: Schema.requiredKey(ThreadDetail.fields.meters),
})

const meterDetails = <M>(
  h: Html.H<M>,
  { context, contextSize, quota }: (typeof ThreadUsageProps.Type)['meters'],
) =>
  h.dl
    .class('usage-facts')
    .children(
      context !== undefined && [
        h.dt('Context'),
        h.dd(
          contextSize
            ? `${tokenCount(contextSize.tokens)} / ${tokenCount(contextSize.window)}`
            : `${context}%`,
        ),
      ],
      quota && [
        h.dt(`Quota · ${quotaWindowLabel(quota.window)}`),
        h.dd.attr('title', quotaResetTitle(quota.resetsAt)).children(`${quota.usedPercent}% used`),
      ],
    )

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

export const ThreadUsage = Html.component({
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
        h.div.class('metrics').children(
          popover
            .trigger({
              element: h.button.class('usage-trigger').attr('type', 'button'),
              openOnHover: true,
              delay: 150,
            })
            .children(
              !hasMeters && h.span.class('metric').children('Usage'),
              context !== undefined && usageMeter(h, 'Context', context),
              quota && usageMeter(h, 'Quota', quota.usedPercent),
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
                      hasMeters && meterDetails(h, h.props.meters),
                      hasMeters && h.props.runUsage && h.div.class('menu-divider'),
                      ...details(h, h.props),
                    ),
                ),
            ),
        ),
    })
  },
})
