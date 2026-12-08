import { ProviderError } from '@harness/agent-loop/model-provider'
import type {
  AccountSignInPrompt,
  ProviderAccountControl,
} from '@harness/agent-loop/model-provider'
import { Effect, Exit, Option } from 'effect'
import type { FileSystem } from 'effect'
import type { ChildProcessSpawner } from 'effect/process'

import {
  defaultAccountFile,
  pendingAccountDirectory,
  readAccount,
  runClaudeAuth,
} from './claude-accounts.ts'
import type { makeClaudeAccounts } from './claude-accounts.ts'
import type { ClaudeLaunch } from './claude-process.ts'

const unavailable = (message: string) =>
  new ProviderError({ reason: 'ProviderUnavailable', message })

const signInLink = /https:\/\/\S+/u

type ClaudeAccounts = Effect.Success<ReturnType<typeof makeClaudeAccounts>>

export const makeClaudeAccountControl = (
  spawner: ChildProcessSpawner.ChildProcessSpawner['Service'],
  fs: FileSystem.FileSystem,
  command: ClaudeLaunch,
  root: string,
  accounts: ClaudeAccounts,
): ProviderAccountControl => {
  const listed = (id: string) =>
    Effect.flatMap(accounts.fresh, (list) => {
      const account = list.find((entry) => entry.id === id)

      return account === undefined
        ? Effect.fail(
            new ProviderError({ reason: 'SignedOut', message: 'This Claude account is gone.' }),
          )
        : Effect.succeed(account)
    })

  const signIn = (onPrompt: (prompt: AccountSignInPrompt) => Effect.Effect<void>) =>
    Effect.gen(function* () {
      const pending = pendingAccountDirectory(root)
      let prompted = false

      yield* fs.makeDirectory(pending, { recursive: true, mode: 0o700 })

      const added = Effect.gen(function* () {
        const code = yield* runClaudeAuth(spawner, command, pending, 'login', (line) => {
          const url = signInLink.exec(line)?.[0]

          if (prompted || url === undefined) {
            return Effect.void
          }

          prompted = true

          return onPrompt({ url })
        })

        if (code !== 0) {
          return yield* unavailable('Claude sign-in did not finish.')
        }

        const account = Option.getOrUndefined(yield* readAccount(spawner, command, pending))

        if (account === undefined) {
          return yield* unavailable('Claude sign-in did not finish.')
        }

        const { account: kept } = yield* accounts.retain(pending, account)

        yield* accounts.fresh

        return { provider: kept.provider, id: kept.id, label: kept.label }
      })

      return yield* added.pipe(
        Effect.onExit((exit) => (Exit.isSuccess(exit) ? Effect.void : accounts.abandon(pending))),
      )
    }).pipe(
      Effect.catchTag('PlatformError', (error) =>
        Effect.fail(unavailable(`Could not start the Claude sign-in (${error.reason._tag}).`)),
      ),
      Effect.timeoutOrElse({
        duration: '10 minutes',
        orElse: () => Effect.fail(unavailable('The Claude sign-in timed out.')),
      }),
    )

  const setDefault = (id: string) =>
    listed(id).pipe(
      Effect.andThen(fs.writeFileString(defaultAccountFile(root), id)),
      Effect.andThen(accounts.fresh),
      Effect.asVoid,
      Effect.catchTag('PlatformError', (error) =>
        Effect.fail(
          unavailable(`Could not save the default Claude account (${error.reason._tag}).`),
        ),
      ),
    )

  const signOut = (id: string) =>
    accounts.signOut(id).pipe(
      Effect.andThen(accounts.fresh),
      Effect.asVoid,
      Effect.catchTag('PlatformError', (error) =>
        Effect.fail(unavailable(`Could not sign out of Claude (${error.reason._tag}).`)),
      ),
    )

  return { provider: 'Claude', signIn, setDefault, signOut }
}
