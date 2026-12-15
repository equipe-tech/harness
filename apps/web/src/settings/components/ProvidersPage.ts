import type { AccountUsage, ProviderUsage } from '@harness/contracts/provider-account'
import { AccountSignIn, ProviderName } from '@harness/contracts/provider-account'
import { ThreadSummary, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Layer, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { badgeClass } from '#components/Badge'
import { buttonClass } from '#components/Button'
import { icon, providerIcon } from '#components/Icon'

import { GetProviderUsage, providerUsageQueries } from '../../queries/GetProviderUsage.ts'
import { WorkspaceClient } from '../../workspace/services/WorkspaceClient.ts'
import { AddAccount, MakeDefaultAccount, SignOutAccount } from '../provider-accounts.ts'
import { accountDiagnostics, providerIssue } from '../provider-diagnostics.ts'
import { currentWindows, limitReached } from '../quota-window.ts'
import { accountKey } from '../usage-preferences.ts'
import { accountMenu } from './AccountMenu.ts'
import type { AccountAction } from './AccountMenu.ts'
import { compactQuota } from './QuotaMeter.ts'
import { SignInPrompt, signInDialog } from './SignInDialog.ts'

type Provider = ThreadSummary['provider']

const providers = ThreadSummary.fields.provider.literals

const ProvidersPageMessage = UiSchema.TaggedEnum({
  ClickedAddAccount: { provider: ProviderName },
  SignInProgressed: { event: AccountSignIn },
  FailedSignIn: {},
  RetriedSignIn: {},
  ClosedSignIn: {},
  ChangedMenu: { key: Schema.NullOr(Schema.String) },
  PickedAccountAction: {
    provider: ProviderName,
    account: Schema.String,
    action: Schema.Literals(['MakeDefault', 'SignOut']),
  },
  ChangedAccount: {},
  FailedAccountChange: { reason: WorkspaceError.fields.reason },
})

const ProvidersPageModel = Schema.Struct({
  menu: Schema.NullOr(Schema.String),
  changing: Schema.NullOr(Schema.Literals(['MakeDefault', 'SignOut'])),
  failure: Schema.NullOr(WorkspaceError.fields.reason),
  signIn: Schema.NullOr(Schema.Struct({ provider: ProviderName, ...SignInPrompt.fields })),
})

type ProvidersPageModel = typeof ProvidersPageModel.Type

type Message = typeof ProvidersPageMessage.Type

type View = {
  readonly model: ProvidersPageModel
  readonly now: number | null
  readonly live: boolean
  readonly busy: boolean
}

const accountRow = (
  h: Html.H<Message>,
  account: AccountUsage,
  index: number | null,
  view: View,
) => {
  const windows = currentWindows(account.windows, view.now)
  const title = index === null ? 'Unlisted account' : account.label
  const detail = accountDiagnostics(account)

  return h.li
    .key(account.id)
    .class('settings-row account-row')
    .children(
      h.div
        .class('settings-row-text')
        .children(
          h.div
            .class('account-identity')
            .children(
              h.span.class('settings-row-title settings-strong truncate').children(title),
              index === 0 && h.span.class(badgeClass({ size: 'sm' })).children('Default'),
              limitReached(windows) &&
                h.span
                  .class(badgeClass({ size: 'sm', variant: 'destructive' }))
                  .children('Limit reached'),
            ),
          detail && h.span.class('settings-row-detail provider-diagnostic').children(detail),
        ),
      windows.length > 0 &&
        h.div
          .class('account-quota')
          .children(windows.map((quota) => compactQuota(h, quota, view.now, title))),
      view.live &&
        index !== null &&
        accountMenu(h, {
          id: `account-menu-${account.provider.toLowerCase()}-${index}`,
          label: account.label,
          open: !view.busy && view.model.menu === accountKey(account),
          isDefault: index === 0,
          busy: view.busy,
          changedOpen: (open) =>
            ProvidersPageMessage.ChangedMenu({ key: open ? accountKey(account) : null }),
          picked: (action: AccountAction) =>
            ProvidersPageMessage.PickedAccountAction({
              provider: account.provider,
              account: account.id,
              action,
            }),
        }),
    )
}

const addAccountButton = (
  h: Html.H<Message>,
  provider: Provider,
  primary: boolean,
  busy: boolean,
) =>
  h.button
    .class(buttonClass({ variant: primary ? 'primary' : 'secondary', size: 'xs' }))
    .attrs({ type: 'button', 'aria-label': `Add ${provider} account` })
    .disabled(busy)
    .on('click', ProvidersPageMessage.ClickedAddAccount({ provider }))
    .children(primary ? undefined : icon(h, 'plus'), 'Add account')

const providerSection = (
  h: Html.H<Message>,
  provider: Provider,
  usage: ProviderUsage,
  view: View,
) => {
  const accounts = usage.accounts.filter((account) => account.provider === provider)
  const listed = accounts.filter(({ id }) => id !== '')
  const unlisted = accounts.filter(({ id }) => id === '')
  const heading = `provider-${provider.toLowerCase()}`
  const issue = usage.issues?.find((item) => item.provider === provider)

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
          view.live && listed.length > 0 && addAccountButton(h, provider, false, view.busy),
        ),
      h.ul.class('settings-rows').children(
        issue &&
          listed.length > 0 &&
          h.li
            .class('settings-row settings-row-detail provider-diagnostic')
            .children(providerIssue(issue)),
        listed.length > 0
          ? listed.map((account, index) => accountRow(h, account, index, view))
          : h.li
              .key('empty')
              .class('settings-row settings-row-empty')
              .children(
                h.p
                  .class('provider-diagnostic')
                  .children(
                    view.busy
                      ? 'Updating accounts…'
                      : issue
                        ? providerIssue(issue)
                        : 'No accounts yet',
                  ),
                view.live && addAccountButton(h, provider, true, view.busy),
              ),
        unlisted.map((account) => accountRow(h, account, null, view)),
      ),
    )
}

const changeFailure = (reason: WorkspaceError['reason']) => {
  switch (reason) {
    case 'NotFound':
      return 'That account is no longer signed in.'
    case 'InvalidAccount':
      return 'That account is still signed in through its CLI. Sign it out there.'
    default:
      return 'Could not change the account. Try again.'
  }
}

const startSignIn = (provider: ProviderName) =>
  AddAccount.make({ provider }).pipe(
    Command.match({
      onSuccess: (event) => ProvidersPageMessage.SignInProgressed({ event }),
      onFailure: () => ProvidersPageMessage.FailedSignIn(),
    }),
  )

const changed = Command.match({
  onSuccess: () => ProvidersPageMessage.ChangedAccount(),
  onFailure: ({ reason }: WorkspaceError) => ProvidersPageMessage.FailedAccountChange({ reason }),
})

const accountChange = (provider: ProviderName, account: string, action: AccountAction) =>
  action === 'MakeDefault'
    ? MakeDefaultAccount.make({ provider, account }).pipe(changed)
    : SignOutAccount.make({ provider, account }).pipe(changed)

const opened = (provider: ProviderName) => ({
  provider,
  url: null,
  code: null,
  failed: false,
})

const changingAccounts = (model: ProvidersPageModel, waiting: boolean) =>
  model.changing !== null || model.signIn !== null || waiting

const pendingChange = (action: ProvidersPageModel['changing']) => {
  switch (action) {
    case 'MakeDefault':
      return 'Changing default account…'
    case 'SignOut':
      return 'Signing out…'
    case null:
      return 'Refreshing accounts…'
  }
}

const providerList = (
  h: Html.H<Message>,
  usage: AsyncResult.AsyncResult<ProviderUsage, WorkspaceError>,
  view: View,
) => {
  if (!AsyncResult.isSuccess(usage)) {
    return h.p
      .class('settings-status')
      .attr('role', AsyncResult.isFailure(usage) ? 'alert' : 'status')
      .children(
        AsyncResult.isFailure(usage)
          ? 'Could not load providers. Refresh to try again.'
          : 'Loading providers…',
      )
  }

  return [
    view.busy &&
      view.model.signIn === null &&
      h.p
        .class('settings-status')
        .attr('role', 'status')
        .children(pendingChange(view.model.changing)),
    ...providers.map((provider) => providerSection(h, provider, usage.value, view)),
  ]
}

export const ProvidersPageNoDeps = Html.component({
  name: 'ProvidersPage',
  props: Schema.Struct({ now: Schema.NullOr(Schema.Number), live: Schema.Boolean }),
  model: ProvidersPageModel,
  message: ProvidersPageMessage,
  queries: providerUsageQueries,
}).make({
  init: () => ({ menu: null, changing: null, failure: null, signIn: null }),
  update: {
    ClickedAddAccount: ($, { provider }) =>
      !$.props.live || changingAccounts($.model, $.queries.usage.waiting)
        ? $.model
        : $.evolve({ signIn: opened(provider), menu: null, failure: null }).run(
            startSignIn(provider),
          ),
    SignInProgressed: ($, { event }) =>
      event._tag === 'SignedIn'
        ? $.evolve({ signIn: null })
        : $.evolve({
            signIn: (prompt) =>
              prompt === null ? prompt : { ...prompt, url: event.url, code: event.code ?? null },
          }),
    FailedSignIn: ($) =>
      $.evolve({ signIn: (prompt) => (prompt === null ? prompt : { ...prompt, failed: true }) }),
    RetriedSignIn: ($) =>
      !$.props.live || $.model.signIn === null
        ? $.model
        : $.evolve({ signIn: opened($.model.signIn.provider) }).run(
            startSignIn($.model.signIn.provider),
          ),
    ClosedSignIn: ($) => $.evolve({ signIn: null }).run(Command.interrupt(AddAccount)),
    ChangedMenu: ($, { key }) =>
      $.evolve({ menu: changingAccounts($.model, $.queries.usage.waiting) ? null : key }),
    PickedAccountAction: ($, { provider, account, action }) =>
      !$.props.live || changingAccounts($.model, $.queries.usage.waiting)
        ? $.model
        : $.evolve({ menu: null, changing: action, failure: null }).run(
            accountChange(provider, account, action),
          ),
    ChangedAccount: ($) => $.evolve({ changing: null }),
    FailedAccountChange: ($, { reason }) => $.evolve({ changing: null, failure: reason }),
  },
  view: (h, model) => {
    const { usage } = h.queries

    const busy =
      changingAccounts(model, usage.waiting) || h.patched.usage || h.isRunning(AddAccount)

    const view = { model, now: h.props.now, live: h.props.live, busy }

    return h.div.class('settings-page').children(
      h.h1.class('settings-title').children('Providers'),
      model.failure !== null &&
        h.p
          .class('settings-status settings-error')
          .attr('role', 'alert')
          .children(changeFailure(model.failure)),
      providerList(h, usage, view),
      signInDialog(h, {
        prompt: model.signIn,
        title: `Add ${model.signIn?.provider ?? ''} account`,
        note: `Open the sign-in page to connect your ${model.signIn?.provider ?? ''} account.`,
        closed: ProvidersPageMessage.ClosedSignIn(),
        retried: ProvidersPageMessage.RetriedSignIn(),
      }),
    )
  },
})

export const ProvidersPage = ProvidersPageNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(
      GetProviderUsage.layer,
      MakeDefaultAccount.layer,
      SignOutAccount.layer,
      AddAccount.layer,
    ).pipe(Layer.provide(WorkspaceClient.layer)),
  ),
)
