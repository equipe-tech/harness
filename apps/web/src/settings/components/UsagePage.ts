import type { AccountUsage } from '@harness/contracts/provider-account'
import { Layer, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Component } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { providerIcon } from '#components/Icon'

import { GetProviderUsage, providerUsageQueries } from '../../queries/GetProviderUsage.ts'
import { WorkspaceClient } from '../../workspace/services/WorkspaceClient.ts'
import { currentWindows, quotaWindowName } from '../quota-window.ts'
import { quotaMeter } from './QuotaMeter.ts'

const accountTitle = ({ provider, id, label }: AccountUsage) =>
  id === '' ? `Unlisted ${provider} account` : label

const windowRows = <M>(h: Html.H<M>, account: AccountUsage, now: number | null) => {
  if (account.windows === null) {
    return h.li.class('settings-row settings-row-empty').children('Usage is unavailable right now')
  }

  const windows = currentWindows(account.windows, now)

  if (windows.length === 0) {
    return h.li.class('settings-row settings-row-empty').children('No usage reported yet')
  }

  return windows.map((quota) => {
    const name = quotaWindowName(quota.window)

    return h.li
      .key(String(quota.window))
      .class('settings-row usage-row')
      .children(
        h.span.class('settings-row-title').children(name),
        quotaMeter(h, quota, now, {
          label: `${accountTitle(account)} ${name}`,
          reset: (text) => `Resets ${text}`,
        }),
      )
  })
}

const accountSection = <M>(h: Html.H<M>, account: AccountUsage, now: number | null) => {
  const heading = `usage-${account.provider}-${encodeURIComponent(account.id)}`

  return h.section
    .key(`${account.provider}-${account.id}`)
    .class('settings-section')
    .attr('aria-labelledby', heading)
    .children(
      h.h2
        .class('settings-section-title provider-title')
        .attr('id', heading)
        .children(providerIcon(h, account.provider), accountTitle(account)),
      h.ul.class('settings-rows').children(windowRows(h, account, now)),
    )
}

const UsagePageNoDeps = Html.component({
  name: 'UsagePage',
  props: Schema.Struct({ now: Schema.NullOr(Schema.Number) }),
  model: Schema.Struct({}),
  message: Schema.Never,
  queries: providerUsageQueries,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) => {
    const { usage } = h.queries

    if (!AsyncResult.isSuccess(usage)) {
      return h.div.class('settings-page').children(
        h.h1.class('settings-title').children('Usage'),
        h.p
          .class('settings-status')
          .attr('role', AsyncResult.isFailure(usage) ? 'alert' : 'status')
          .children(
            AsyncResult.isFailure(usage)
              ? 'Could not load usage. Refresh to try again.'
              : 'Loading usage…',
          ),
      )
    }

    return h.div
      .class('settings-page')
      .children(
        h.h1.class('settings-title').children('Usage'),
        (usage.waiting || h.patched.usage) &&
          h.p.class('settings-status').attr('role', 'status').children('Refreshing usage…'),
        usage.value.accounts.length === 0
          ? h.p.class('settings-status').children('Connect a provider account to see its usage.')
          : usage.value.accounts.map((account) => accountSection(h, account, h.props.now)),
      )
  },
})

export const UsagePage = UsagePageNoDeps.pipe(
  Component.provide(GetProviderUsage.layer.pipe(Layer.provide(WorkspaceClient.layer))),
)
