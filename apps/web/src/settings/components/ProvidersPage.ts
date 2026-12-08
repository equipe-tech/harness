import { ThreadSummary } from '@harness/contracts/workspace-rpc'
import type { AccountUsage, ProviderUsage } from '@harness/contracts/workspace-rpc'
import { Layer, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Component } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { badgeClass } from '#components/Badge'
import { providerIcon } from '#components/Icon'

import { GetProviderUsage } from '../../queries/GetProviderUsage.ts'
import { WorkspaceClient } from '../../workspace/services/WorkspaceClient.ts'
import { limitReached } from '../quota-window.ts'
import { compactQuota } from './QuotaMeter.ts'

type Provider = ThreadSummary['provider']

const providers = ThreadSummary.fields.provider.literals

const accountRow = <M>(h: Html.H<M>, account: AccountUsage, index: number, now: number | null) =>
  h.li
    .key(account.id)
    .class('settings-row account-row')
    .children(
      h.div
        .class('account-identity')
        .children(
          h.span.class('settings-row-title settings-strong truncate').children(account.label),
          index === 0 && h.span.class(badgeClass({ size: 'sm' })).children('Default'),
          limitReached(account.windows) &&
            h.span
              .class(badgeClass({ size: 'sm', variant: 'destructive' }))
              .children('Limit reached'),
        ),
      account.windows.length > 0 &&
        h.div
          .class('account-quota')
          .children(account.windows.map((quota) => compactQuota(h, quota, now, account.label))),
    )

const providerSection = <M>(
  h: Html.H<M>,
  provider: Provider,
  usage: ProviderUsage,
  now: number | null,
) => {
  const accounts = usage.accounts.filter((account) => account.provider === provider)
  const heading = `provider-${provider.toLowerCase()}`

  return h.section
    .key(provider)
    .class('settings-section')
    .attr('aria-labelledby', heading)
    .children(
      h.div
        .class('settings-section-header')
        .children(
          h.h2
            .class('settings-section-title provider-title')
            .attr('id', heading)
            .children(providerIcon(h, provider), provider),
        ),
      accounts.length > 0
        ? h.ul
            .class('settings-rows')
            .children(accounts.map((account, index) => accountRow(h, account, index, now)))
        : h.div
            .class('settings-rows')
            .children(h.p.class('settings-row settings-row-empty').children('No accounts yet')),
    )
}

const queries = { usage: { query: GetProviderUsage, args: () => ({}) } }

export const ProvidersPageNoDeps = Html.component({
  name: 'ProvidersPage',
  props: Schema.Struct({ now: Schema.NullOr(Schema.Number) }),
  model: Schema.Struct({}),
  message: Schema.Never,
  queries,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) => {
    const { usage } = h.queries

    return h.div.class('settings-page').children(
      h.h1.class('settings-title').children('Providers'),
      AsyncResult.isSuccess(usage)
        ? providers.map((provider) => providerSection(h, provider, usage.value, h.props.now))
        : h.p
            .class('settings-status')
            .attr('role', AsyncResult.isFailure(usage) ? 'alert' : 'status')
            .children(
              AsyncResult.isFailure(usage)
                ? 'Could not load providers. Refresh to try again.'
                : 'Loading providers…',
            ),
    )
  },
})

export const ProvidersPage = ProvidersPageNoDeps.pipe(
  Component.provide(GetProviderUsage.layer.pipe(Layer.provide(WorkspaceClient.layer))),
)
