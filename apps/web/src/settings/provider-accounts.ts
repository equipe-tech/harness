import { AccountSignIn, AccountTarget, ProviderName } from '@harness/contracts/provider-account'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import { Command, Query } from 'effect/ui'

import { GetProviderUsage } from '../queries/GetProviderUsage.ts'
import {
  AccountSignInStream,
  WorkspaceClient,
  workspaceFailure,
} from '../workspace/services/WorkspaceClient.ts'

export const AccountsTag = Query.Tag('accounts')

const refreshAccounts = () => [AccountsTag, GetProviderUsage]

const changeAccount = (
  { provider, account }: typeof AccountTarget.Type,
  action: 'MakeDefault' | 'SignOut',
) =>
  GetProviderUsage.patch({}, (usage) => {
    const { accounts } = usage
    const selected = accounts.find((entry) => entry.provider === provider && entry.id === account)

    if (selected === undefined) {
      return usage
    }

    const others = accounts.filter((entry) => entry !== selected)

    if (action === 'SignOut') {
      return { ...usage, accounts: others }
    }

    const first = accounts.findIndex((entry) => entry.provider === provider && entry.id !== '')

    return { ...usage, accounts: others.toSpliced(first, 0, selected) }
  })

export class AddAccount extends Command.Service<AddAccount>()('settings/AddAccount', {
  args: { provider: ProviderName },
  success: AccountSignIn,
  error: WorkspaceError,
  stream: true,
  mode: 'switch',
  invalidates: refreshAccounts,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      AccountSignInStream,
      (signIn) =>
        ({ provider }) =>
          signIn(provider),
    ),
  )
}

export class MakeDefaultAccount extends Command.Service<MakeDefaultAccount>()(
  'settings/MakeDefaultAccount',
  {
    args: AccountTarget.fields,
    error: WorkspaceError,
    invalidates: refreshAccounts,
    optimistic: (target) => [changeAccount(target, 'MakeDefault')],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return (target) => client.MakeDefaultAccount(target).pipe(Effect.mapError(workspaceFailure))
    }),
  )
}

export class SignOutAccount extends Command.Service<SignOutAccount>()('settings/SignOutAccount', {
  args: AccountTarget.fields,
  error: WorkspaceError,
  invalidates: refreshAccounts,
  optimistic: (target) => [changeAccount(target, 'SignOut')],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return (target) => client.SignOutAccount(target).pipe(Effect.mapError(workspaceFailure))
    }),
  )
}
