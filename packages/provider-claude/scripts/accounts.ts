import { BunRuntime, BunServices } from '@effect/platform-bun'
import { matchAccount } from '@harness/agent-loop/model-provider'
import { Console, Effect, FileSystem, Option } from 'effect'
import { ChildProcessSpawner } from 'effect/process'

import {
  accountEnvironment,
  defaultAccountsDirectory,
  makeClaudeAccounts,
  pendingAccountDirectory,
  readAccount,
} from '../src/claude-accounts.ts'
import type { ClaudeAccount, ClaudeAccounts } from '../src/claude-accounts.ts'
import { unavailable } from '../src/claude-process.ts'
import type { ClaudeLaunch } from '../src/claude-process.ts'

const command: ClaudeLaunch = {
  command: 'claude',
  args: [],
  cwd: process.cwd(),
  env: {},
  cacheTtl: '1h',
}

const usage = 'Usage: bun packages/provider-claude/scripts/accounts.ts list|add|remove <account>'

const describe = (account: ClaudeAccount, isDefault = false) =>
  [
    `${account.label} (${account.id})`,
    ...(isDefault ? ['default'] : []),
    ...(account.directory === undefined ? ['claude CLI'] : []),
  ].join(', ')

const failWith = (message: string) =>
  Effect.sync(() => {
    process.exitCode = 1
  }).pipe(Effect.andThen(Console.error(message)))

const runClaude = (args: ReadonlyArray<string>, directory: string) =>
  Effect.tryPromise({
    try: () =>
      Bun.spawn(['claude', ...args], {
        env: Object.fromEntries(
          Object.entries({ ...process.env, ...accountEnvironment(command, directory) }).filter(
            (entry): entry is [string, string] => entry[1] !== undefined,
          ),
        ),
        stdio: ['inherit', 'inherit', 'inherit'],
      }).exited,
    catch: (cause) =>
      unavailable(
        `Could not start claude. ${cause instanceof Error ? cause.message : 'Check that the CLI is installed.'}`,
      ),
  })

const list = (accounts: ClaudeAccounts) =>
  Effect.flatMap(accounts.list(), (listed) =>
    Console.log(
      listed.length === 0
        ? 'No Claude account is signed in.'
        : listed.map((account, index) => describe(account, index === 0)).join('\n'),
    ),
  )

const add = (accounts: ClaudeAccounts) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const pending = pendingAccountDirectory(defaultAccountsDirectory)

    yield* fs.makeDirectory(pending, { recursive: true, mode: 0o700 })

    const connected = Effect.gen(function* () {
      yield* runClaude(['auth', 'login', '--claudeai'], pending)

      const added = yield* readAccount(spawner, command, pending)

      if (Option.isNone(added)) {
        return yield* failWith('The Claude sign-in did not complete.')
      }

      const { account, existing } = yield* accounts.retain(pending, added.value)

      return yield* Console.log(
        existing
          ? `Claude account ${describe(account)} is already connected.`
          : `Connected Claude account ${describe(account)}.`,
      )
    })

    yield* connected.pipe(Effect.ensuring(accounts.abandon(pending)))
  })

const remove = (accounts: ClaudeAccounts, target: string) =>
  Effect.gen(function* () {
    const match = matchAccount(yield* accounts.list(), target)

    if (match._tag === 'Missing') {
      return yield* failWith(`No connected Claude account matches ${target}.`)
    }

    if (match._tag === 'Ambiguous') {
      return yield* failWith(
        `${target} matches several Claude accounts. Pass one of these keys: ${match.accounts.map(({ id }) => id).join(', ')}.`,
      )
    }

    const found = match.account

    return yield* accounts.signOut(found.id).pipe(
      Effect.andThen(Console.log(`Removed Claude account ${describe(found)}.`)),
      Effect.catch((error) => failWith(error.message)),
    )
  })

const showUsage = Effect.sync(() => {
  process.exitCode = 1
}).pipe(Effect.andThen(Console.error(usage)))

const action = (accounts: ClaudeAccounts, [name, target, ...extra]: ReadonlyArray<string>) => {
  if (extra.length > 0) {
    return showUsage
  }

  if (name === 'list' && target === undefined) {
    return list(accounts)
  }

  if (name === 'add' && target === undefined) {
    return add(accounts)
  }

  return name === 'remove' && target !== undefined ? remove(accounts, target) : showUsage
}

const run = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const forDirectory = yield* makeClaudeAccounts(spawner, fs, command, defaultAccountsDirectory)

  yield* action(forDirectory(command.cwd), process.argv.slice(2))
})

BunRuntime.runMain(
  run.pipe(
    Effect.tapError((error) => Console.error(error.message)),
    Effect.provide(BunServices.layer),
  ),
  { disableErrorReporting: true },
)
