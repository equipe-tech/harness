import { AccountSignIn, AccountTarget, ProviderName } from '@harness/contracts/provider-account'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import { Command, Query } from 'effect/ui'

import {
  AccountSignInStream,
  WorkspaceClient,
  workspaceFailure,
} from '../workspace/services/WorkspaceClient.ts'

export const AccountsTag = Query.Tag('accounts')

export class AddAccount extends Command.Service<AddAccount>()('settings/AddAccount', {
  args: { provider: ProviderName },
  success: AccountSignIn,
  error: WorkspaceError,
  stream: true,
  mode: 'switch',
  invalidates: () => [AccountsTag],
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
  { args: AccountTarget.fields, error: WorkspaceError, invalidates: () => [AccountsTag] },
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
  invalidates: () => [AccountsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return (target) => client.SignOutAccount(target).pipe(Effect.mapError(workspaceFailure))
    }),
  )
}
