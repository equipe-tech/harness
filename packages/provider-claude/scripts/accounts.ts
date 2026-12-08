import { join } from 'node:path'

import { BunRuntime, BunServices } from '@effect/platform-bun'
import { matchAccount } from '@harness/agent-loop/model-provider'
import { Console, Effect, FileSystem, Option } from 'effect'
import { ChildProcessSpawner } from 'effect/process'

import {
  accountEnvironment,
  defaultAccountsDirectory,
  makeClaudeAccounts,
  readAccount,
} from '../src/claude-accounts.ts'
import type { ClaudeAccount } from '../src/claude-accounts.ts'
import type { ClaudeLaunch } from '../src/claude-process.ts'

const command: ClaudeLaunch = {
  command: 'claude',
  args: [],
  cwd: process.cwd(),
  env: {},
  cacheTtl: '1h',
}

const usage = 'Usage: bun packages/provider-claude/scripts/accounts.ts list|add|remove <account>'

const describe = (account: ClaudeAccount) =>
  `${account.label} (${account.id})${account.directory === undefined ? ', default' : ''}`

const runClaude = (args: ReadonlyArray<string>, directory: string) =>
  Effect.promise(
    () =>
      Bun.spawn(['claude', ...args], {
        env: Object.fromEntries(
          Object.entries({ ...process.env, ...accountEnvironment(command, directory) }).filter(
            (entry): entry is [string, string] => entry[1] !== undefined,
          ),
        ),
        stdio: ['inherit', 'inherit', 'inherit'],
      }).exited,
  )

type Accounts = Effect.Success<ReturnType<typeof makeClaudeAccounts>>

const list = (accounts: Accounts) =>
  Effect.flatMap(accounts.list, (listed) =>
    Console.log(
      listed.length === 0
        ? 'No Claude account is signed in.'
        : listed.map((account) => describe(account)).join('\n'),
    ),
  )

const add = (accounts: Accounts) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

    yield* fs.makeDirectory(defaultAccountsDirectory, { recursive: true, mode: 0o700 })

    const directory = join(
      defaultAccountsDirectory,
      `${Date.now().toString().padStart(15, '0')}-${crypto.randomUUID().slice(0, 8)}`,
    )

    yield* fs.makeDirectory(directory, { mode: 0o700 })

    yield* runClaude(['auth', 'login', '--claudeai'], directory)

    const added = yield* readAccount(spawner, command, directory)

    const others = (yield* accounts.all).filter((account) => account.directory !== directory)

    const duplicate = Option.flatMap(added, ({ id }) =>
      Option.fromUndefinedOr(others.find((account) => account.id === id)),
    )

    if (Option.isNone(added) || Option.isSome(duplicate)) {
      yield* fs.remove(directory, { recursive: true })

      return yield* Option.isSome(duplicate)
        ? Console.log(`Claude account ${describe(duplicate.value)} is already connected.`)
        : Console.error('The Claude sign-in did not complete.')
    }

    return yield* Console.log(`Connected Claude account ${describe(added.value)}.`)
  })

const failWith = (message: string) =>
  Effect.sync(() => {
    process.exitCode = 1
  }).pipe(Effect.andThen(Console.error(message)))

const remove = (accounts: Accounts, target: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const match = matchAccount(yield* accounts.list, target)

    if (match._tag === 'Missing') {
      return yield* failWith(`No connected Claude account matches ${target}.`)
    }

    if (match._tag === 'Ambiguous') {
      return yield* failWith(
        `${target} matches several Claude accounts. Pass one of these keys: ${match.accounts.map(({ id }) => id).join(', ')}.`,
      )
    }

    const found = match.account

    const directories = (yield* accounts.all).flatMap(({ id, directory }) =>
      id === found.id && directory !== undefined ? [directory] : [],
    )

    if (directories.length === 0) {
      return yield* failWith(
        'The default Claude account follows the claude CLI sign-in. Run `claude auth logout` to remove it.',
      )
    }

    for (const directory of directories) {
      if ((yield* runClaude(['auth', 'logout'], directory)) !== 0) {
        return yield* failWith(
          `Could not sign out of Claude account ${describe(found)} in ${directory}. The directory stays in place. Run the command again.`,
        )
      }

      yield* fs.remove(directory, { recursive: true })
    }

    return yield* Console.log(`Removed Claude account ${describe(found)}.`)
  })

const showUsage = Effect.sync(() => {
  process.exitCode = 1
}).pipe(Effect.andThen(Console.error(usage)))

const action = (accounts: Accounts, [name, target, ...extra]: ReadonlyArray<string>) => {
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
  const accounts = yield* makeClaudeAccounts(spawner, fs, command, defaultAccountsDirectory)

  yield* action(accounts, process.argv.slice(2))
})

BunRuntime.runMain(
  run.pipe(
    Effect.tapError((error) => Console.error(error.message)),
    Effect.provide(BunServices.layer),
  ),
  { disableErrorReporting: true },
)
