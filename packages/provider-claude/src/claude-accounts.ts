import { homedir } from 'node:os'
import { join } from 'node:path'

import { ProviderError } from '@harness/agent-loop/model-provider'
import type { ProviderAccount } from '@harness/agent-loop/model-provider'
import { Clock, Effect, Option, Schema, Semaphore, Stream } from 'effect'
import type { FileSystem } from 'effect'
import type { ChildProcessSpawner } from 'effect/process'
import { ChildProcess } from 'effect/process'

import { launchEnvironment } from './claude-launch.ts'
import type { ClaudeLaunch } from './claude-process.ts'

export const defaultAccountsDirectory = join(homedir(), '.harness', 'claude-accounts')

export const defaultAccountFile = (root: string) => join(root, '.default')

export type ClaudeAccount = ProviderAccount & {
  readonly provider: 'Claude'
  readonly directory: string | undefined
}

const AuthStatus = Schema.Struct({
  loggedIn: Schema.Boolean,
  email: Schema.optionalKey(Schema.NullOr(Schema.String)),
  orgId: Schema.optionalKey(Schema.NullOr(Schema.String)),
})

const decodeStatus = Schema.decodeUnknownOption(Schema.fromJsonString(AuthStatus))

const statusTtl = 30_000

const unavailable = (message: string) =>
  new ProviderError({ reason: 'ProviderUnavailable', message })

export const accountKey = (email: string, organization: string | undefined) =>
  new Bun.CryptoHasher('sha256')
    .update(`${organization ?? ''}\n${email.trim().toLowerCase()}`)
    .digest('hex')
    .slice(0, 32)

export const accountEnvironment = (command: ClaudeLaunch, directory: string | undefined) => ({
  ...launchEnvironment(command.env, command.cacheTtl),
  ...(directory !== undefined && { CLAUDE_CONFIG_DIR: directory }),
})

export const readAccount = Effect.fnUntraced(
  function* (
    spawner: ChildProcessSpawner.ChildProcessSpawner['Service'],
    command: ClaudeLaunch,
    directory: string | undefined,
  ) {
    const child = yield* spawner.spawn(
      ChildProcess.make(command.command, [...command.args, 'auth', 'status', '--json'], {
        extendEnv: true,
        env: accountEnvironment(command, directory),
        cwd: command.cwd,
        stdin: 'ignore',
        stderr: 'ignore',
        detached: false,
        killSignal: 'SIGKILL',
      }),
    )

    const output = yield* Stream.mkString(child.stdout.pipe(Stream.decodeText()))

    yield* child.exitCode

    return Option.flatMap(decodeStatus(output), (status) =>
      status.loggedIn && status.email
        ? Option.some<ClaudeAccount>({
            provider: 'Claude',
            id: accountKey(status.email, status.orgId ?? undefined),
            label: status.email,
            directory,
          })
        : Option.none(),
    )
  },
  (effect) =>
    effect.pipe(
      Effect.scoped,
      Effect.catchTag('PlatformError', (error) =>
        Effect.fail(unavailable(`Could not read the Claude sign-in (${error.reason._tag}).`)),
      ),
      Effect.timeoutOrElse({
        duration: '10 seconds',
        orElse: () => Effect.fail(unavailable('The Claude sign-in check timed out.')),
      }),
    ),
)

export const accountDirectories = (fs: FileSystem.FileSystem, root: string) =>
  fs.readDirectory(root).pipe(
    Effect.map((names) => names.filter((name) => !name.startsWith('.')).toSorted()),
    Effect.flatMap((names) =>
      Effect.filter(names, (name) =>
        fs.stat(join(root, name)).pipe(
          Effect.map(({ type }) => type === 'Directory'),
          Effect.orElseSucceed(() => false),
        ),
      ),
    ),
    Effect.map((names) => names.map((name) => join(root, name))),
    Effect.orElseSucceed((): ReadonlyArray<string> => []),
  )

export const makeClaudeAccounts = Effect.fnUntraced(function* (
  spawner: ChildProcessSpawner.ChildProcessSpawner['Service'],
  fs: FileSystem.FileSystem,
  command: ClaudeLaunch,
  root: string,
) {
  const permits = yield* Semaphore.make(1)
  let cached: { readonly at: number; readonly accounts: ReadonlyArray<ClaudeAccount> } | undefined

  const readAll = Effect.gen(function* () {
    const directories = [undefined, ...(yield* accountDirectories(fs, root))]

    const found = yield* Effect.forEach(
      directories,
      (directory) => readAccount(spawner, command, directory).pipe(Effect.option),
      { concurrency: 4 },
    )

    return found.flatMap((entry) => Option.toArray(Option.flatten(entry)))
  })

  const read = Effect.gen(function* () {
    const accounts: Array<ClaudeAccount> = []

    for (const account of yield* readAll) {
      if (!accounts.some(({ id }) => id === account.id)) {
        accounts.push(account)
      }
    }

    return accounts
  })

  const defaultFirst = (list: ReadonlyArray<ClaudeAccount>) =>
    fs.readFileString(defaultAccountFile(root)).pipe(
      Effect.map((saved) => {
        const chosen = list.find(({ id }) => id === saved.trim())

        return chosen === undefined ? list : [chosen, ...list.filter((entry) => entry !== chosen)]
      }),
      Effect.orElseSucceed(() => list),
    )

  const cachedList = (fresh: boolean) =>
    permits.withPermit(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis

        if (!fresh && cached !== undefined && now - cached.at < statusTtl) {
          return cached.accounts
        }

        const accounts = yield* read

        cached = { at: yield* Clock.currentTimeMillis, accounts }

        return accounts
      }),
    )

  const load = (fresh: boolean) => Effect.flatMap(cachedList(fresh), defaultFirst)

  const signedInAs = (account: ClaudeAccount) =>
    readAccount(spawner, command, account.directory).pipe(
      Effect.option,
      Effect.map((current) => Option.getOrUndefined(Option.flatten(current))?.id === account.id),
    )

  const find = (id: string) =>
    Effect.gen(function* () {
      const listed = (yield* load(false)).find((account) => account.id === id)

      if (listed !== undefined && (yield* signedInAs(listed))) {
        return listed
      }

      return (yield* load(true)).find((account) => account.id === id)
    })

  return { list: load(false), fresh: load(true), all: readAll, find }
})
