import type { ProviderUsage } from '@harness/contracts/provider-account'
import { AccountSignIn, ProviderName } from '@harness/contracts/provider-account'
import { ThreadSummary, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Layer, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { providerIcon } from '#components/Icon'

import { GetProviderUsage, providerUsageQueries } from '../../queries/GetProviderUsage.ts'
import { WorkspaceClient } from '../../workspace/services/WorkspaceClient.ts'
import { AddAccount, MakeDefaultAccount, SignOutAccount } from '../provider-accounts.ts'
import { providerIssue } from '../provider-diagnostics.ts'
import { providerNotices } from '../provider-notices.ts'
import type { AccountAction } from './AccountMenu.ts'
import { providerAccounts } from './ProviderAccounts.ts'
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
  ToggledAccount: { key: Schema.String },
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
  expanded: Schema.Array(Schema.String),
  changing: Schema.NullOr(Schema.Literals(['MakeDefault', 'SignOut'])),
  failure: Schema.NullOr(WorkspaceError.fields.reason),
  signIn: Schema.NullOr(Schema.Struct({ provider: ProviderName, ...SignInPrompt.fields })),
  outdated: Schema.NullOr(Schema.Number),
})

type ProvidersPageModel = typeof ProvidersPageModel.Type

type Message = typeof ProvidersPageMessage.Type

type View = {
  readonly model: ProvidersPageModel
  readonly now: number | null
  readonly live: boolean
  readonly busy: boolean
}

const providerSection = (
  h: Html.H<Message>,
  provider: Provider,
  usage: ProviderUsage,
  view: View,
) => {
  const heading = `provider-${provider.toLowerCase()}`
  const issue = usage.issues?.find((item) => item.provider === provider)
  const note = issue?.status === 'Unavailable' ? providerIssue(issue) : undefined

  return h.section
    .key(provider)
    .class('settings-section')
    .attr('aria-labelledby', heading)
    .children(
      h.h2
        .class('settings-section-title provider-title')
        .attr('id', heading)
        .children(providerIcon(h, provider), provider),
      providerAccounts(h, {
        provider,
        accounts: usage.accounts.filter((account) => account.provider === provider),
        empty: view.busy
          ? 'Updating accounts…'
          : `No ${provider} accounts on this host. Add one and usage appears here.`,
        note,
        now: view.now,
        live: view.live,
        busy: view.busy,
        menu: view.model.menu,
        expanded: view.model.expanded,
        added: ProvidersPageMessage.ClickedAddAccount({ provider }),
        changedMenu: (key) => ProvidersPageMessage.ChangedMenu({ key }),
        picked: (account, action) =>
          ProvidersPageMessage.PickedAccountAction({
            provider: account.provider,
            account: account.id,
            action,
          }),
        toggled: (key) => ProvidersPageMessage.ToggledAccount({ key }),
      }),
    )
}

const notices = (h: Html.H<Message>, usage: ProviderUsage, view: View) =>
  providerNotices(usage, view.now).map((notice) =>
    h.div
      .key(notice.key)
      .class('settings-notice settings-notice-alert')
      .children(
        h.p.children(notice.text),
        notice.signIn !== null &&
          view.live &&
          h.button
            .class(buttonClass({ variant: 'secondary', size: 'xs' }))
            .attr('type', 'button')
            .disabled(view.busy)
            .on('click', ProvidersPageMessage.ClickedAddAccount({ provider: notice.signIn }))
            .children('Sign in'),
      ),
  )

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

type Usage = AsyncResult.AsyncResult<ProviderUsage, WorkspaceError>

const readAt = (usage: Usage) => (AsyncResult.isSuccess(usage) ? usage.timestamp : null)

const changingAccounts = (model: ProvidersPageModel, usage: Usage) =>
  model.changing !== null ||
  model.signIn !== null ||
  (usage.waiting && model.outdated !== null && model.outdated === readAt(usage))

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

const providerList = (h: Html.H<Message>, usage: Usage, view: View) => {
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
    ...notices(h, usage.value, view),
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
  init: () => ({
    menu: null,
    expanded: [],
    changing: null,
    failure: null,
    signIn: null,
    outdated: null,
  }),
  update: {
    ClickedAddAccount: ($, { provider }) =>
      !$.props.live || changingAccounts($.model, $.queries.usage)
        ? $.model
        : $.evolve({ signIn: opened(provider), menu: null, failure: null }).run(
            startSignIn(provider),
          ),
    SignInProgressed: ($, { event }) =>
      event._tag === 'SignedIn'
        ? $.evolve({ signIn: null, outdated: readAt($.queries.usage) }).run(
            Command.interrupt(AddAccount),
          )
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
      $.evolve({ menu: changingAccounts($.model, $.queries.usage) ? null : key }),
    ToggledAccount: ($, { key }) =>
      $.evolve({
        expanded: (keys) =>
          keys.includes(key) ? keys.filter((item) => item !== key) : [...keys, key],
      }),
    PickedAccountAction: ($, { provider, account, action }) =>
      !$.props.live || changingAccounts($.model, $.queries.usage)
        ? $.model
        : $.evolve({ menu: null, changing: action, failure: null }).run(
            accountChange(provider, account, action),
          ),
    ChangedAccount: ($) => $.evolve({ changing: null, outdated: readAt($.queries.usage) }),
    FailedAccountChange: ($, { reason }) =>
      $.evolve({ changing: null, failure: reason, outdated: readAt($.queries.usage) }),
  },
  view: (h, model) => {
    const { usage } = h.queries

    const busy = changingAccounts(model, usage) || h.patched.usage || h.isRunning(AddAccount)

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
