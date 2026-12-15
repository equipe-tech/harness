import type { ProviderAccountControl, ProviderError } from '@harness/agent-loop/model-provider'
import { AccountSignIn } from '@harness/contracts/provider-account'
import type { AccountTarget } from '@harness/contracts/provider-account'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Context, Effect, Layer, Queue, Stream } from 'effect'

type Provider = AccountTarget['provider']

const changeFailures: Partial<Record<ProviderError['reason'], WorkspaceError['reason']>> = {
  SignedOut: 'NotFound',
  InvalidRequest: 'InvalidAccount',
}

const changeFailed = (error: ProviderError) =>
  new WorkspaceError({ reason: changeFailures[error.reason] ?? 'Unavailable' })

export class ProviderAccounts extends Context.Service<
  ProviderAccounts,
  {
    readonly add: (provider: Provider) => Stream.Stream<AccountSignIn, WorkspaceError>
    readonly makeDefault: (target: AccountTarget) => Effect.Effect<void, WorkspaceError>
    readonly signOut: (target: AccountTarget) => Effect.Effect<void, WorkspaceError>
  }
>()('@harness/server/ProviderAccounts') {
  static readonly readOnly = Layer.succeed(ProviderAccounts, {
    add: () => Stream.fail(new WorkspaceError({ reason: 'ReadOnly' })),
    makeDefault: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
    signOut: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
  })

  static readonly fromControls = (
    controls: ReadonlyArray<ProviderAccountControl>,
    invalidate: (target: AccountTarget) => Effect.Effect<void> = () => Effect.void,
  ) => {
    const control = (provider: Provider): Effect.Effect<ProviderAccountControl, WorkspaceError> => {
      const found = controls.find((entry) => entry.provider === provider)

      return found === undefined
        ? Effect.fail(new WorkspaceError({ reason: 'NotFound' }))
        : Effect.succeed(found)
    }

    return Layer.succeed(ProviderAccounts, {
      add: (provider) =>
        Stream.callback<AccountSignIn, WorkspaceError>((queue) =>
          control(provider).pipe(
            Effect.flatMap(({ signIn }) =>
              signIn((prompt) =>
                Queue.offer(
                  queue,
                  AccountSignIn.cases.Prompted.make({
                    url: prompt.url,
                    ...(prompt.code !== undefined && { code: prompt.code }),
                  }),
                ).pipe(Effect.asVoid),
              ).pipe(Effect.mapError(() => new WorkspaceError({ reason: 'Unavailable' }))),
            ),
            Effect.tap(({ id }) => invalidate({ provider, account: id })),
            Effect.flatMap((account) =>
              Queue.offer(queue, AccountSignIn.cases.SignedIn.make({ account })),
            ),
            Effect.andThen(Queue.end(queue)),
            Effect.catch((error) => Queue.fail(queue, error)),
          ),
        ),
      makeDefault: ({ provider, account }) =>
        control(provider).pipe(
          Effect.flatMap(({ setDefault }) =>
            setDefault(account).pipe(Effect.mapError(changeFailed)),
          ),
        ),
      signOut: ({ provider, account }) =>
        control(provider).pipe(
          Effect.flatMap(({ signOut }) => signOut(account).pipe(Effect.mapError(changeFailed))),
          Effect.tap(() => invalidate({ provider, account })),
        ),
    })
  }
}
