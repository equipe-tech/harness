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
import { currentWindows, limitReached } from '../quota-window.ts'
import { compactQuota } from './QuotaMeter.ts'

type Provider = ThreadSummary['provider']

const providers = ThreadSummary.fields.provider.literals

const accountRow = <M>(
  h: Html.H<M>,
  account: AccountUsage,
  badge: string | false,
  now: number | null,
) => {
  const windows = currentWindows(account.windows, now)
  const title = account.id === '' ? 'Unlisted account' : account.label

  return h.li
    .key(account.id)
    .class('settings-row account-row')
    .children(
      h.div
        .class('account-identity')
        .children(
          h.span.class('settings-row-title settings-strong truncate').children(title),
          badge !== false && h.span.class(badgeClass({ size: 'sm' })).children(badge),
          limitReached(windows) &&
            h.span
              .class(badgeClass({ size: 'sm', variant: 'destructive' }))
              .children('Limit reached'),
        ),
      windows.length > 0 &&
        h.div
          .class('account-quota')
          .children(windows.map((quota) => compactQuota(h, quota, now, title))),
    )
}

const providerSection = <M>(
  h: Html.H<M>,
  provider: Provider,
  usage: ProviderUsage,
  now: number | null,
) => {
  const accounts = usage.accounts.filter((account) => account.provider === provider)
  const listed = accounts.filter(({ id }) => id !== '')
  const unlisted = accounts.filter(({ id }) => id === '')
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
      h.ul.class('settings-rows').children(
        listed.length > 0
          ? listed.map((account, index) => accountRow(h, account, index === 0 && 'Default', now))
          : h.li.key('empty').class('settings-row settings-row-empty').children('No accounts yet'),
        unlisted.map((account) => accountRow(h, account, false, now)),
      ),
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
