import { homedir } from 'node:os'
import { join } from 'node:path'

import { ProviderError } from '@harness/agent-loop/model-provider'
import type { AccountLookup, ProviderAccount } from '@harness/agent-loop/model-provider'
import {
  Array as Arr,
  Cache,
  Clock,
  Effect,
  Exit,
  Option,
  Request,
  RequestResolver,
  Schema,
  Semaphore,
  Stream,
} from 'effect'
import type { FileSystem } from 'effect'
import type { ChildProcessSpawner } from 'effect/process'

import { launchEnvironment } from './claude-launch.ts'
import type { ClaudeLaunch } from './claude-process.ts'
import { claudeCommand, unavailable } from './claude-process.ts'
import { accountKey, configuredCommand } from './recorded-account.ts'

export const defaultAccountsDirectory = join(homedir(), '.harness', 'claude-accounts')

export const defaultAccountFile = (root: string) => join(root, '.default')

export const pendingAccountDirectory = (root: string) =>
  join(root, `.pending-${crypto.randomUUID()}`)

const accountDirectoryName = (now: number) =>
  `${now.toString().padStart(15, '0')}-${crypto.randomUUID().slice(0, 8)}`

export type ClaudeAccount = ProviderAccount & {
  readonly provider: 'Claude'
  readonly directory: string | undefined
  readonly organization?: string
}

interface VerifySignIn extends Request.Request<Option.Option<ClaudeAccount>, ProviderError> {
  readonly directory: string | undefined
}

const checkFailed = (message: string) =>
  new ProviderError({ reason: 'AccountCheckFailed', message })

const verifySignIn = Request.of<VerifySignIn>()

const unverified = (scan: { readonly checkFailed: boolean }, message: string) =>
  (scan.checkFailed ? checkFailed : unavailable)(message)

const AuthStatus = Schema.Struct({
  loggedIn: Schema.Boolean,
  email: Schema.optionalKey(Schema.NullOr(Schema.String)),
  orgId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  orgName: Schema.optionalKey(Schema.NullOr(Schema.String)),
})

const decodeStatus = Schema.decodeUnknownOption(Schema.fromJsonString(AuthStatus))

const statusTtl = 30_000
const probeLimit = 4
const launchCheckLimit = 16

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
      claudeCommand(command, ['auth', 'status', '--json'], accountEnvironment(command, directory)),
    )

    const output = yield* Stream.mkString(child.stdout.pipe(Stream.decodeText()))

    const code = yield* child.exitCode
    const status = Option.getOrUndefined(decodeStatus(output))

    if (status?.loggedIn === false) {
      return Option.none<ClaudeAccount>()
    }

    if (code !== 0 || !status?.email?.trim()) {
      return yield* checkFailed('Could not verify the Claude sign-in.')
    }

    return Option.some<ClaudeAccount>({
      provider: 'Claude',
      id: accountKey(status.email, status.orgId ?? undefined),
      label: status.email,
      directory,
      ...(status.orgName && { organization: status.orgName }),
    })
  },
  (effect) =>
    effect.pipe(
      Effect.scoped,
      Effect.catchTag('PlatformError', (error) =>
        Effect.fail(unavailable(`Could not read the Claude sign-in (${error.reason._tag}).`)),
      ),
      Effect.timeoutOrElse({
        duration: '10 seconds',
        orElse: () => Effect.fail(checkFailed('The Claude sign-in check timed out.')),
      }),
    ),
)

export const runClaudeAuth = Effect.fnUntraced(function* (
  spawner: ChildProcessSpawner.ChildProcessSpawner['Service'],
  command: ClaudeLaunch,
  directory: string | undefined,
  action: 'login' | 'logout',
  onLine: (line: string) => Effect.Effect<void>,
) {
  const child = yield* spawner.spawn(
    claudeCommand(command, ['auth', action], accountEnvironment(command, directory)),
  )

  yield* child.stdout.pipe(Stream.decodeText(), Stream.splitLines, Stream.runForEach(onLine))

  return yield* child.exitCode
}, Effect.scoped)

const defaultFirst = (list: ReadonlyArray<ClaudeAccount>, saved: string) => {
  const chosen = list.find(({ id }) => id === saved)

  return chosen === undefined ? list : [chosen, ...list.filter((entry) => entry !== chosen)]
}

const accountEntries = Effect.fnUntraced(function* (fs: FileSystem.FileSystem, root: string) {
  const entries = yield* Effect.result(fs.readDirectory(root))

  if (entries._tag === 'Failure') {
    return { names: [], incomplete: entries.failure.reason._tag !== 'NotFound' }
  }

  return { names: entries.success.filter((name) => !name.startsWith('.')), incomplete: false }
})

const accountDirectories = Effect.fnUntraced(function* (fs: FileSystem.FileSystem, root: string) {
  const { names, incomplete } = yield* accountEntries(fs, root)

  const [paths, failures] = yield* Effect.partition(names.toSorted(), (name) => {
    const path = join(root, name)

    return Effect.map(fs.stat(path), ({ type }) =>
      type === 'Directory' ? Option.some(path) : Option.none(),
    )
  })

  return { directories: Arr.getSomes(paths), incomplete: incomplete || failures.length > 0 }
})

const signInChecks = (
  spawner: ChildProcessSpawner.ChildProcessSpawner['Service'],
  command: ClaudeLaunch,
  launchChecks: Semaphore.Semaphore,
) => {
  const probes = Semaphore.makeUnsafe(probeLimit)

  const untilIdle = probes.withPermits(probeLimit)(Effect.void)

  const collect = probes
    .withPermitsIfAvailable(probeLimit)(Effect.void)
    .pipe(
      Effect.flatMap((idle) =>
        Option.isSome(idle)
          ? Effect.yieldNow
          : Effect.raceFirst(untilIdle, Effect.sleep('24 millis')),
      ),
    )

  const checks = RequestResolver.makeGrouped<VerifySignIn, string | undefined>({
    key: ({ request }) => request.directory,
    resolver: Effect.fnUntraced(function* (entries, directory) {
      const current = yield* probes.withPermit(
        launchChecks.withPermit(readAccount(spawner, command, directory)),
      )

      for (const entry of entries) {
        yield* Request.succeed(entry, current)
      }
    }),
  }).pipe(RequestResolver.setDelayEffect(collect))

  return (directory: string | undefined) => Effect.request(verifySignIn({ directory }), checks)
}

export type ClaudeAccounts = ReturnType<Effect.Success<ReturnType<typeof makeClaudeAccounts>>>

export const makeClaudeAccounts = Effect.fnUntraced(function* (
  spawner: ChildProcessSpawner.ChildProcessSpawner['Service'],
  fs: FileSystem.FileSystem,
  command: ClaudeLaunch,
  root: string,
) {
  const changes = yield* Semaphore.make(1)
  const launchChecks = yield* Semaphore.make(launchCheckLimit)
  const scans = yield* Semaphore.make(probeLimit)
  const commandFor = yield* configuredCommand(command)

  const onlyCli = Effect.map(
    accountEntries(fs, root),
    ({ names, incomplete }) => !incomplete && names.length === 0,
  )

  const readAll = (cwd: string) =>
    Effect.gen(function* () {
      const { directories, incomplete } = yield* accountDirectories(fs, root)

      const [found, failures] = yield* Effect.partition(
        [undefined, ...directories],
        (directory) => scans.withPermit(readAccount(spawner, commandFor(cwd), directory)),
        { concurrency: probeLimit },
      )

      return {
        accounts: Arr.getSomes(found),
        incomplete: incomplete || failures.length > 0,
        checkFailed: failures.some(({ reason }) => reason === 'AccountCheckFailed'),
      }
    })

  const savedDefault = fs.readFileString(defaultAccountFile(root)).pipe(
    Effect.map((saved) => saved.trim()),
    Effect.orElseSucceed(() => ''),
  )

  const snapshots = yield* Cache.makeWith(
    (cwd: string) =>
      Effect.gen(function* () {
        const saved = yield* savedDefault
        const { accounts, incomplete } = yield* readAll(cwd)

        return { accounts: Arr.dedupeWith(accounts, (a, b) => a.id === b.id), incomplete, saved }
      }),
    {
      capacity: 128,
      timeToLive: (exit) => (Exit.isSuccess(exit) && !exit.value.incomplete ? statusTtl : 0),
    },
  )

  const invalidate = Cache.invalidateAll(snapshots)

  const signOutDirectory = (directory: string) =>
    Effect.gen(function* () {
      const code = yield* runClaudeAuth(spawner, command, directory, 'logout', () => Effect.void)

      if (code !== 0) {
        return yield* unavailable(
          `Could not sign out of the Claude account in ${directory}. Try again.`,
        )
      }

      yield* fs.remove(directory, { recursive: true, force: true })
    })

  const keepForCleanup = (pending: string) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) =>
      fs.rename(pending, join(root, accountDirectoryName(now))),
    )

  const discard = (pending: string) =>
    signOutDirectory(pending).pipe(Effect.catchTag('ProviderError', () => keepForCleanup(pending)))

  const abandon = (pending: string) =>
    Effect.gen(function* () {
      if (!(yield* fs.exists(pending))) {
        return
      }

      const used = yield* fs.readDirectory(pending).pipe(
        Effect.map((entries) => entries.length > 0),
        Effect.orElseSucceed(() => true),
      )

      const signedIn =
        used &&
        (yield* readAccount(spawner, command, pending).pipe(
          Effect.map(Option.isSome),
          Effect.orElseSucceed(() => true),
        ))

      yield* signedIn ? discard(pending) : fs.remove(pending, { recursive: true, force: true })
    }).pipe(Effect.ignore)

  const pinDefault = (current: ReadonlyArray<ClaudeAccount>) =>
    Effect.gen(function* () {
      const saved = yield* savedDefault
      const [first] = defaultFirst(current, saved)

      if (first !== undefined && first.id !== saved) {
        yield* fs.writeFileString(defaultAccountFile(root), first.id)
      }
    })

  const retain = (pending: string, added: ClaudeAccount) =>
    changes
      .withPermit(
        Effect.gen(function* () {
          const { accounts: current, incomplete } = yield* readAll(command.cwd)
          const existing = current.find(({ id }) => id === added.id)

          if (existing !== undefined) {
            yield* discard(pending)

            return { account: existing, existing: true }
          }

          if (!incomplete) {
            yield* pinDefault(current)
          }

          const directory = join(root, accountDirectoryName(yield* Clock.currentTimeMillis))

          yield* fs.rename(pending, directory)

          return { account: { ...added, directory }, existing: false }
        }),
      )
      .pipe(Effect.ensuring(invalidate))

  const clearDefault = (id: string) =>
    Effect.gen(function* () {
      if ((yield* savedDefault) === id) {
        yield* fs.remove(defaultAccountFile(root), { force: true })
      }
    })

  const signOut = (id: string) =>
    changes
      .withPermit(
        Effect.gen(function* () {
          const scan = yield* readAll(command.cwd)
          const copies = scan.accounts.filter((account) => account.id === id)

          if (copies.length === 0 && !scan.incomplete) {
            yield* clearDefault(id)

            return yield* new ProviderError({
              reason: 'SignedOut',
              message: 'This Claude account is gone.',
            })
          }

          for (const { directory } of copies) {
            if (directory !== undefined) {
              yield* signOutDirectory(directory)
            }
          }

          if (copies.some(({ directory }) => directory === undefined)) {
            return yield* new ProviderError({
              reason: 'InvalidRequest',
              message:
                'This Claude account stays signed in through the claude CLI. Run `claude auth logout` to remove it.',
            })
          }

          if (scan.incomplete) {
            return yield* unverified(
              scan,
              'Could not verify that this Claude account is signed out everywhere. Try again.',
            )
          }

          yield* clearDefault(id)
        }),
      )
      .pipe(Effect.ensuring(invalidate))

  return (cwd: string) => {
    const snapshot = Cache.get(snapshots, cwd)

    const load = Effect.fnUntraced(function* (preferred?: string) {
      const saved = yield* savedDefault
      const wanted = preferred ?? saved

      if (wanted) {
        yield* Cache.invalidateWhen(
          snapshots,
          cwd,
          (cached) =>
            (preferred !== undefined || cached.saved !== saved) &&
            !cached.accounts.some(({ id }) => id === wanted),
        )
      }

      const { accounts, incomplete } = yield* snapshot

      return { accounts: defaultFirst(accounts, saved), incomplete }
    })

    const inspect = load()

    const fresh = Effect.andThen(
      invalidate,
      Effect.map(inspect, ({ accounts }) => accounts),
    )

    const list = Effect.fnUntraced(function* ({ preferred, refresh }: AccountLookup = {}) {
      if (refresh) {
        const previous = yield* Cache.getSuccess(snapshots, cwd)

        if (Option.isSome(previous)) {
          yield* Cache.invalidateWhen(snapshots, cwd, (entry) => entry === previous.value)
        }
      }

      const { accounts, incomplete } = yield* load(preferred)

      if (incomplete && preferred !== undefined && !accounts.some(({ id }) => id === preferred)) {
        return yield* unavailable('Could not verify the selected Claude account.')
      }

      return accounts
    })

    const launch = commandFor(cwd)
    const verify = signInChecks(spawner, launch, launchChecks)

    const bind = Effect.gen(function* () {
      const current = yield* verify(undefined)

      if ((yield* onlyCli) && !(yield* Cache.has(snapshots, cwd))) {
        yield* Cache.set(snapshots, cwd, {
          accounts: Option.toArray(current),
          incomplete: false,
          saved: '',
        })
      }

      return current
    })

    const signedInAs = (account: ClaudeAccount) =>
      readAccount(spawner, launch, account.directory).pipe(
        Effect.map((current) => Option.getOrUndefined(current)?.id === account.id),
      )

    const find = (id: string) =>
      Effect.gen(function* () {
        const cached = Option.getOrUndefined(yield* Cache.getSuccess(snapshots, cwd))
        const listed = cached?.accounts.find((account) => account.id === id)

        if (listed !== undefined) {
          const current = yield* verify(listed.directory).pipe(Effect.orElseSucceed(Option.none))

          if (Option.isSome(current) && current.value.id === id) {
            return current.value
          }
        }

        if (cached) {
          yield* Cache.invalidateWhen(snapshots, cwd, (entry) => entry === cached)
        }

        const current = yield* readAll(cwd)

        const found = current.accounts.find((account) => account.id === id)

        if (!found && current.incomplete) {
          return yield* unverified(current, 'Could not verify the selected Claude account.')
        }

        return found
      })

    return {
      command: launch,
      inspect,
      list,
      fresh,
      find,
      verify,
      bind,
      onlyCli,
      signedInAs,
      retain,
      abandon,
      signOut,
    }
  }
})
