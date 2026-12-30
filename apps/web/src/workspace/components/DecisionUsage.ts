import { ThreadId } from '@harness/contracts/ids'
import { Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Html } from 'effect/ui/html'

import { GetObserverReport } from '../../queries/GetObserverReport.ts'
import { counted } from '../count-label.ts'
import { decisionUsage, reviewText, spentText } from '../decision-usage.ts'
import type { DecisionUsage } from '../decision-usage.ts'

type H = Html.H<never>

const dayFormat = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' })

const row = (h: H, title: string, detail: string, value: string) =>
  h.div
    .key(title)
    .class('settings-row')
    .children(
      h.dt
        .class('settings-row-text')
        .children(
          h.span.class('settings-row-title').children(title),
          h.span.class('settings-row-detail').children(detail),
        ),
      h.dd.class('decision-usage-value').children(value),
    )

const threadUsage = (h: H, { share, spent, reviews }: DecisionUsage) =>
  h.p
    .class('direction-usage')
    .children(
      'Decisions used ',
      h.strong.children(share),
      ' of this thread',
      h.span.children(`${spent} · ${counted(reviews, 'review')}`),
    )

const workspaceUsage = (h: H, usage: DecisionUsage) => {
  const { since, share, spent, tokenShare, observer, guidance } = usage
  const { suggested, approved, answers, perDecision } = usage

  return h.section
    .class('settings-section')
    .attr('aria-labelledby', 'decision-usage')
    .children(
      h.div
        .class('settings-section-header')
        .children(
          h.h2
            .class('settings-section-title')
            .attr('id', 'decision-usage')
            .children('Decision usage'),
          h.span.class('settings-row-detail').children(`Since ${dayFormat.format(since)}`),
        ),
      h.dl
        .class('settings-rows')
        .children(
          row(
            h,
            'Share of Harness usage',
            tokenShare === undefined ? spent : `${spent} · ${tokenShare} of tokens`,
            share,
          ),
          row(h, 'Reviewing your messages', reviewText(usage), spentText(observer)),
          row(h, 'Approved decisions in requests', 'Estimated', spentText(guidance)),
          row(
            h,
            'Suggestions approved',
            answers.length > 0 ? answers.join(' · ') : `${suggested} suggested`,
            `${approved} of ${suggested}`,
          ),
          perDecision && row(h, 'Review cost per approved decision', '', spentText(perDecision)),
        ),
    )
}

export const DecisionUsageSummary = Html.component({
  name: 'DecisionUsageSummary',
  props: Schema.Struct({ thread: Schema.NullOr(ThreadId), live: Schema.Boolean }),
  model: Schema.Struct({}),
  message: Schema.Never,
  restore: false,
  queries: {
    report: {
      query: GetObserverReport,
      args: ({ props }) => (props.live ? { thread: props.thread } : undefined),
      restore: false,
    },
  },
}).make({
  init: () => ({}),
  update: {},
  view: (h) => {
    const { report } = h.queries
    const usage = AsyncResult.isSuccess(report) ? decisionUsage(report.value) : undefined

    if (!usage) {
      return AsyncResult.isFailure(report)
        ? h.p
            .class('settings-row-error')
            .attr('role', 'alert')
            .children('Could not load decision usage.')
        : h.text('')
    }

    return h.props.thread === null ? workspaceUsage(h, usage) : threadUsage(h, usage)
  },
})
