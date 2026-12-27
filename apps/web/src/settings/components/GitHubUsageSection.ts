import { reservesQuota } from '@harness/contracts/github-connection'
import type { GitHubQuota, GitHubUsage } from '@harness/contracts/github-connection'
import { AsyncResult } from 'effect/reactivity'
import type { Html } from 'effect/ui/html'

import { quotaBar } from './QuotaMeter.ts'

const labels = { graphql: 'GraphQL API', rest: 'REST API' } as const

const count = new Intl.NumberFormat()

const clock = new Intl.DateTimeFormat(undefined, { timeStyle: 'short' })

const quotaRow = <M>(h: Html.H<M>, label: string, quota: GitHubQuota, readAt: number) => {
  const { limit, remaining, resetsAt } = quota
  const percent = limit === 0 ? 0 : Math.round((remaining / limit) * 100)

  return h.div.class('settings-row').children(
    h.div
      .class('settings-row-text')
      .children(
        h.span.class('settings-row-title').children(label),
        h.span
          .class('settings-row-detail')
          .children(
            `${count.format(remaining)} of ${count.format(limit)} left, resets at ${clock.format(resetsAt)}`,
          ),
      ),
    h.div
      .class('quota github-quota')
      .attr('data-limit', reservesQuota(quota, readAt) ? '' : undefined)
      .children(quotaBar(h, percent, `${label} left`)),
  )
}

const usageRows = <M>(h: Html.H<M>, usage: GitHubUsage, readAt: number) => [
  reservesQuota(usage.graphql, readAt) &&
    h.p
      .class('settings-status')
      .attr('role', 'status')
      .children(
        `Less than 10% is left. Automatic pull request updates pause until ${clock.format(usage.graphql.resetsAt)}. Your own actions still work.`,
      ),
  h.div
    .class('settings-rows')
    .children(
      quotaRow(h, labels.graphql, usage.graphql, readAt),
      quotaRow(h, labels.rest, usage.rest, readAt),
    ),
]

export const gitHubUsageSection = <M>(
  h: Html.H<M>,
  usage: AsyncResult.AsyncResult<GitHubUsage, unknown>,
) =>
  h.section
    .class('settings-section')
    .attr('aria-labelledby', 'github-usage')
    .children(
      h.h2.class('settings-section-title').attr('id', 'github-usage').children('API usage'),
      AsyncResult.isSuccess(usage)
        ? usageRows(h, usage.value, usage.timestamp)
        : h.p
            .class('settings-status')
            .attr('role', AsyncResult.isFailure(usage) ? 'alert' : 'status')
            .children(
              AsyncResult.isFailure(usage)
                ? 'Could not read the API usage. Check again.'
                : 'Checking API usage…',
            ),
    )
