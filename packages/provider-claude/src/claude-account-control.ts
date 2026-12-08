import { join } from 'node:path'

import { ProviderError } from '@harness/agent-loop/model-provider'
import type {
  AccountSignInPrompt,
  ProviderAccountControl,
} from '@harness/agent-loop/model-provider'
import { Effect, Exit, Option, Stream } from 'effect'
import type { FileSystem } from 'effect'
import type { ChildProcessSpawner } from 'effect/process'
import { ChildProcess } from 'effect/process'

import { accountEnvironment, defaultAccountFile, readAccount } from './claude-accounts.ts'
import type { ClaudeAccount } from './claude-accounts.ts'
import type { ClaudeLaunch } from './claude-process.ts'

const unavailable = (message: string) =>
  new ProviderError({ reason: 'ProviderUnavailable', message })

const signInLink = /https:\/\/\S+/u

type ClaudeAccounts = {
  readonly fresh: Effect.Effect<ReadonlyArray<ClaudeAccount>>
  readonly all: Effect.Effect<ReadonlyArray<ClaudeAccount>>
}

const runAuth = Effect.fnUntraced(function* (
  spawner: ChildProcessSpawner.ChildProcessSpawner['Service'],
  command: ClaudeLaunch,
  directory: string | undefined,
  action: 'login' | 'logout',
  onLine: (line: string) => Effect.Effect<void>,
) {
  const child = yield* spawner.spawn(
    ChildProcess.make(command.command, [...command.args, 'auth', action], {
      extendEnv: true,
      env: accountEnvironment(command, directory),
      cwd: command.cwd,
      stdin: 'ignore',
      stderr: 'ignore',
      detached: false,
      killSignal: 'SIGKILL',
    }),
  )

  yield* child.stdout.pipe(Stream.decodeText(), Stream.splitLines, Stream.runForEach(onLine))

  return yield* child.exitCode
}, Effect.scoped)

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
      const directory = join(root, crypto.randomUUID())
      let prompted = false

      yield* fs.makeDirectory(directory, { recursive: true })

      const added = Effect.gen(function* () {
        const code = yield* runAuth(spawner, command, directory, 'login', (line) => {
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

        const account = Option.getOrUndefined(yield* readAccount(spawner, command, directory))

        if (account === undefined) {
          return yield* unavailable('Claude sign-in did not finish.')
        }

        const duplicate = (yield* accounts.all).some(
          (entry) => entry.id === account.id && entry.directory !== directory,
        )

        if (duplicate) {
          yield* fs.remove(directory, { recursive: true })
        }

        yield* accounts.fresh

        return { provider: account.provider, id: account.id, label: account.label }
      })

      return yield* added.pipe(
        Effect.onExit((exit) =>
          Exit.isSuccess(exit)
            ? Effect.void
            : fs.remove(directory, { recursive: true, force: true }).pipe(Effect.ignore),
        ),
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
    Effect.gen(function* () {
      const account = yield* listed(id)
      const code = yield* runAuth(spawner, command, account.directory, 'logout', () => Effect.void)

      if (code !== 0) {
        return yield* unavailable('Claude sign-out did not finish.')
      }

      if (account.directory !== undefined) {
        yield* fs.remove(account.directory, { recursive: true, force: true })
      }

      yield* accounts.fresh
    }).pipe(
      Effect.catchTag('PlatformError', (error) =>
        Effect.fail(unavailable(`Could not sign out of Claude (${error.reason._tag}).`)),
      ),
    )

  return { provider: 'Claude', signIn, setDefault, signOut }
}
