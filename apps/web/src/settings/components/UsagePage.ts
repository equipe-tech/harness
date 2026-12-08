import type { AccountUsage } from '@harness/contracts/provider-account'
import { Layer, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Component } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { providerIcon } from '#components/Icon'

import { GetProviderUsage } from '../../queries/GetProviderUsage.ts'
import { WorkspaceClient } from '../../workspace/services/WorkspaceClient.ts'
import { quotaWindowName } from '../quota-window.ts'
import { quotaMeter } from './QuotaMeter.ts'

const accountSection = <M>(h: Html.H<M>, account: AccountUsage, now: number | null) => {
  const heading = `usage-${account.provider}-${account.id}`.toLowerCase()

  return h.section
    .key(`${account.provider}-${account.id}`)
    .class('settings-section')
    .attr('aria-labelledby', heading)
    .children(
      h.h2
        .class('settings-section-title provider-title')
        .attr('id', heading)
        .children(providerIcon(h, account.provider), account.label),
      h.ul.class('settings-rows').children(
        account.windows.length === 0
          ? h.li.class('settings-row settings-row-empty').children('No usage reported yet')
          : account.windows.map((quota) => {
              const name = quotaWindowName(quota.window)

              return h.li
                .key(String(quota.window))
                .class('settings-row usage-row')
                .children(
                  h.span.class('settings-row-title').children(name),
                  quotaMeter(h, quota, now, {
                    label: `${account.label} ${name}`,
                    reset: (text) => `Resets ${text}`,
                  }),
                )
            }),
      ),
    )
}

const queries = { usage: { query: GetProviderUsage, args: () => ({}) } }

export const UsagePageNoDeps = Html.component({
  name: 'UsagePage',
  props: Schema.Struct({ now: Schema.NullOr(Schema.Number) }),
  model: Schema.Struct({}),
  message: Schema.Never,
  queries,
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
        usage.value.accounts.length === 0
          ? h.p.class('settings-status').children('Connect a provider account to see its usage.')
          : usage.value.accounts.map((account) => accountSection(h, account, h.props.now)),
      )
  },
})

export const UsagePage = UsagePageNoDeps.pipe(
  Component.provide(GetProviderUsage.layer.pipe(Layer.provide(WorkspaceClient.layer))),
)
