import type { Quota } from '@harness/contracts/provider-quota'
import { ThreadSummary } from '@harness/contracts/workspace-rpc'
import type { AccountChoice, NewChat } from '@harness/contracts/workspace-rpc'
import { Layer, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Component } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { badgeClass } from '#components/Badge'
import { providerIcon } from '#components/Icon'

import { GetNewChat } from '../../queries/GetNewChat.ts'
import { WorkspaceClient } from '../../workspace/services/WorkspaceClient.ts'
import { quotaResetLabel, quotaResetTitle, quotaWindowLabel } from '../quota-window.ts'

type Provider = ThreadSummary['provider']

const providers = ThreadSummary.fields.provider.literals

const quotaMeter = <M>(h: Html.H<M>, provider: Provider, quota: Quota, now: number | null) => {
  const window = quotaWindowLabel(quota.window)

  return h.div
    .class('quota')
    .attr('data-limit', quota.usedPercent >= 100 ? '' : undefined)
    .children(
      h.span.class('quota-window').children(window),
      h.meter.attrs({
        min: '0',
        max: '100',
        value: String(quota.usedPercent),
        'aria-label': `${provider} ${window} quota`,
      }),
      h.span.class('quota-percent').children(`${quota.usedPercent}%`),
      h.span
        .class('quota-reset')
        .attr('title', quotaResetTitle(quota.resetsAt))
        .children(now === null ? '' : quotaResetLabel(quota.resetsAt, now)),
    )
}

const accountRow = <M>(h: Html.H<M>, account: AccountChoice, index: number) =>
  h.li
    .key(account.id)
    .class('settings-row account-row')
    .children(
      h.span.class('settings-row-title truncate').children(account.label),
      index === 0 && h.span.class(badgeClass({ size: 'sm' })).children('Default'),
    )

const providerSection = <M>(
  h: Html.H<M>,
  provider: Provider,
  data: NewChat,
  now: number | null,
) => {
  const accounts = data.accounts.filter((account) => account.provider === provider)
  const observed = data.quotas[provider]

  const quota =
    observed !== undefined && (now === null || observed.resetsAt > now) ? observed : undefined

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
          quota !== undefined && quotaMeter(h, provider, quota, now),
        ),
      accounts.length > 0
        ? h.ul
            .class('settings-rows')
            .children(accounts.map((account, index) => accountRow(h, account, index)))
        : h.div
            .class('settings-rows')
            .children(h.p.class('settings-row settings-row-empty').children('No accounts yet')),
    )
}

const queries = { newChat: { query: GetNewChat, args: () => ({}) } }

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
    const { newChat } = h.queries

    return h.div.class('settings-page').children(
      h.h1.class('settings-title').children('Providers'),
      AsyncResult.isSuccess(newChat)
        ? providers.map((provider) => providerSection(h, provider, newChat.value, h.props.now))
        : h.p
            .class('settings-status')
            .attr('role', AsyncResult.isFailure(newChat) ? 'alert' : 'status')
            .children(
              AsyncResult.isFailure(newChat)
                ? 'Could not load providers. Refresh to try again.'
                : 'Loading providers…',
            ),
    )
  },
})

export const ProvidersPage = ProvidersPageNoDeps.pipe(
  Component.provide(GetNewChat.layer.pipe(Layer.provide(WorkspaceClient.layer))),
)
