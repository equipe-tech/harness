import { expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtempDisposable, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { ModelProvider } from '@harness/agent-loop/model-provider'
import type { AccountSignInPrompt } from '@harness/agent-loop/model-provider'
import { Deferred, Effect, Fiber, FileSystem } from 'effect'
import { ChildProcessSpawner } from 'effect/process'

import { makeClaudeAccounts } from './claude-accounts.ts'
import { stubCommand, stubLayer } from './provider-claude.fixture.ts'
import { accountKey } from './recorded-account.ts'

const labels = (accounts: ReadonlyArray<{ readonly label: string }>) =>
  accounts.map(({ label }) => label)

const withRoot = async <A>(run: (root: string) => Promise<A>) => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'harness-claude-control-'))

  return await run(root.path)
}

const withControl = <A, E>(
  root: string,
  env: Record<string, string>,
  run: (
    control: NonNullable<ModelProvider['Service']['accountControls']>[number],
    list: Effect.Effect<ReadonlyArray<{ readonly label: string }>, unknown>,
  ) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const provider = yield* ModelProvider
    const [control] = provider.accountControls ?? []

    if (control === undefined) {
      return yield* Effect.die('Missing Claude account control')
    }

    return yield* run(control, provider.accounts?.() ?? Effect.succeed([]))
  }).pipe(
    Effect.provide(stubLayer({ accountsDirectory: root, env: { STUB_DEFAULT_EMAIL: '', ...env } })),
    Effect.runPromise,
  )

test('adds a Claude account in its own directory, makes it the default, and signs it out', () =>
  withRoot(async (root) => {
    const observed = await withControl(
      root,
      { STUB_DEFAULT_EMAIL: 'first@example.com', STUB_LOGIN_EMAIL: 'added@example.com' },
      (control, list) =>
        Effect.gen(function* () {
          const prompts: Array<AccountSignInPrompt> = []
          const added = yield* control.signIn((prompt) => Effect.sync(() => prompts.push(prompt)))
          const afterSignIn = labels(yield* list)

          yield* control.setDefault(added.id)

          const afterDefault = labels(yield* list)

          yield* control.signOut(added.id)

          return { added, prompts, afterSignIn, afterDefault, afterSignOut: labels(yield* list) }
        }),
    )

    expect(observed).toMatchObject({
      added: { provider: 'Claude', label: 'added@example.com' },
      prompts: [{ url: 'https://claude.ai/oauth/authorize?stub=1' }],
      afterSignIn: ['first@example.com', 'added@example.com'],
      afterDefault: ['added@example.com', 'first@example.com'],
      afterSignOut: ['first@example.com'],
    })

    expect(await readdir(root)).toEqual([])
  }))

const managedCopy = async (root: string, name: string, email: string) => {
  await mkdir(join(root, name))

  await writeFile(join(root, name, 'stub-email'), email)
}

const stubId = (email: string) => accountKey(email, 'stub-org')

test('removes the new directory when the Claude sign-in does not finish', () =>
  withRoot(async (root) => {
    const failure = await withControl(root, {}, (control) =>
      Effect.flip(control.signIn(() => Effect.void)),
    )

    expect(failure).toMatchObject({ reason: 'ProviderUnavailable' })

    expect(await readdir(root)).toEqual([])
  }))

test('removes the new directory when the Claude CLI cannot start', () =>
  withRoot(async (root) => {
    const failure = await Effect.gen(function* () {
      const [control] = (yield* ModelProvider).accountControls ?? []

      return yield* Effect.flip(control?.signIn(() => Effect.void) ?? Effect.die('Missing'))
    }).pipe(
      Effect.provide(stubLayer({ accountsDirectory: root, command: join(root, 'no-claude') })),
      Effect.runPromise,
    )

    expect(failure).toMatchObject({
      message: 'Could not start the Claude sign-in (NotFound).',
    })

    expect(await readdir(root)).toEqual([])
  }))

const abandon = async (root: string, prepare: (pending: string) => Promise<void>) => {
  const pending = join(root, 'accounts', '.pending-sign-in')
  const logouts = join(root, 'logouts')

  await mkdir(pending, { recursive: true })

  await prepare(pending)

  await Effect.gen(function* () {
    const accounts = yield* makeClaudeAccounts(
      yield* ChildProcessSpawner.ChildProcessSpawner,
      yield* FileSystem.FileSystem,
      {
        ...stubCommand,
        cwd: root,
        env: { STUB_DEFAULT_EMAIL: '', STUB_LOGOUT_LOG: logouts },
        cacheTtl: '1h',
      },
      join(root, 'accounts'),
    )

    yield* accounts(root).abandon(pending)
  }).pipe(Effect.provide(BunServices.layer), Effect.runPromise)

  return {
    pending,
    left: await readdir(join(root, 'accounts')),
    logouts: existsSync(logouts) ? await readFile(logouts, 'utf8') : '',
  }
}

test('signs out an abandoned sign-in that reached an account and skips an unused directory', () =>
  withRoot(async (root) => {
    const used = await abandon(root, (pending) =>
      writeFile(join(pending, 'stub-email'), 'late@example.com'),
    )

    expect(used).toEqual({ pending: used.pending, left: [], logouts: `${used.pending}\n` })

    await rm(join(root, 'logouts'))

    expect(await abandon(root, () => Promise.resolve())).toMatchObject({ left: [], logouts: '' })
  }))

test.skipIf(process.getuid?.() === 0)('keeps an unreadable abandoned sign-in for cleanup', () =>
  withRoot(async (root) => {
    const { left } = await abandon(root, (pending) => chmod(pending, 0o000))

    await Promise.all(left.map((name) => chmod(join(root, 'accounts', name), 0o700)))

    expect(left).toEqual([expect.stringMatching(/^\d{15}-/u)])
  }),
)

test('keeps the original directory and signs out the discarded copy when an account signs in again', () =>
  withRoot(async (root) => {
    const logouts = join(root, '..', `${root.split('/').at(-1)}-logouts`)

    const observed = await withControl(
      root,
      { STUB_LOGIN_EMAIL: 'same@example.com', STUB_LOGOUT_LOG: logouts },
      (control, list) =>
        Effect.gen(function* () {
          yield* control.signIn(() => Effect.void)

          const first = yield* Effect.promise(() => readdir(root))

          yield* control.signIn(() => Effect.void)

          const second = yield* Effect.promise(() => readdir(root))

          return { first, second, listed: labels(yield* list) }
        }),
    )

    expect(observed.second).toEqual(observed.first)
    expect(observed.first).toHaveLength(1)
    expect(observed.listed).toEqual(['same@example.com'])

    const loggedOut = (await readFile(logouts, 'utf8')).trim().split('\n')

    await rm(logouts, { force: true })

    expect(loggedOut).toHaveLength(1)
    expect(loggedOut[0]).toContain(join(root, '.pending-'))
  }))

test('signs out every copy of an account, clears its default, and keeps the remaining default after it returns', () =>
  withRoot(async (root) => {
    await managedCopy(root, '000000000000001-copy', 'twice@example.com')

    await managedCopy(root, '000000000000002-copy', 'twice@example.com')

    await managedCopy(root, '000000000000003-kept', 'kept@example.com')

    await writeFile(join(root, '.default'), stubId('twice@example.com'))

    const observed = await withControl(
      root,
      { STUB_LOGIN_EMAIL: 'twice@example.com' },
      (control, list) =>
        Effect.gen(function* () {
          yield* control.signOut(stubId('twice@example.com'))

          const afterSignOut = yield* Effect.promise(() => readdir(root))

          yield* control.signIn(() => Effect.void)

          return { afterSignOut, afterReturn: labels(yield* list) }
        }),
    )

    expect(observed).toEqual({
      afterSignOut: ['000000000000003-kept'],
      afterReturn: ['kept@example.com', 'twice@example.com'],
    })
  }))

test('keeps the first account when a new Claude account sorts ahead of it', () =>
  withRoot(async (root) => {
    await managedCopy(root, 'ffffffff-0000-4000-8000-000000000000', 'first@example.com')

    const listed = await withControl(
      root,
      { STUB_LOGIN_EMAIL: 'added@example.com' },
      (control, list) =>
        control.signIn(() => Effect.void).pipe(Effect.andThen(list), Effect.map(labels)),
    )

    expect(listed).toEqual(['first@example.com', 'added@example.com'])
  }))

test('reports an account that stays signed in through the claude CLI after its copies sign out', () =>
  withRoot(async (root) => {
    await managedCopy(root, '000000000000001-copy', 'cli@example.com')

    const observed = await withControl(
      root,
      { STUB_DEFAULT_EMAIL: 'cli@example.com' },
      (control, list) =>
        Effect.gen(function* () {
          const failure = yield* Effect.flip(control.signOut(stubId('cli@example.com')))

          return {
            failure: failure.reason,
            directories: yield* Effect.promise(() => readdir(root)),
            listed: labels(yield* list),
          }
        }),
    )

    expect(observed).toEqual({
      failure: 'InvalidRequest',
      directories: [],
      listed: ['cli@example.com'],
    })
  }))

test('keeps the saved default when an account is added while the default cannot be checked', () =>
  withRoot(async (root) => {
    await mkdir(join(root, '000000000000001-saved'))

    await managedCopy(root, '000000000000002-other', 'other@example.com')

    await writeFile(join(root, '.default'), stubId('saved@example.com'))

    const listed = await withControl(
      root,
      { STUB_LOGIN_EMAIL: 'added@example.com' },
      (control, list) =>
        Effect.gen(function* () {
          yield* control.signIn(() => Effect.void)

          yield* Effect.promise(() =>
            writeFile(join(root, '000000000000001-saved', 'stub-email'), 'saved@example.com'),
          )

          return labels(yield* list)
        }),
    )

    expect(listed).toEqual(['saved@example.com', 'other@example.com', 'added@example.com'])
  }))

test('reports an unverified account and keeps the default when the new default cannot be checked', () =>
  withRoot(async (root) => {
    await mkdir(join(root, '000000000000001-unchecked'))

    await writeFile(join(root, '.default'), stubId('saved@example.com'))

    const failure = await withControl(root, {}, (control) =>
      Effect.flip(control.setDefault(stubId('unchecked@example.com'))),
    )

    expect(failure).toMatchObject({
      reason: 'AccountCheckFailed',
      message: 'Could not verify the selected Claude account.',
    })

    expect(await readFile(join(root, '.default'), 'utf8')).toBe(stubId('saved@example.com'))
  }))

test.each([
  ['no copy', []],
  ['only one copy', ['000000000000002-verified']],
])(
  'reports an unverified sign-out and keeps the default when %s can be checked',
  (_name, verified) =>
    withRoot(async (root) => {
      const id = stubId('same@example.com')

      await mkdir(join(root, '000000000000001-unchecked'))

      await Promise.all(verified.map((name) => managedCopy(root, name, 'same@example.com')))

      await writeFile(join(root, '.default'), id)

      const failure = await withControl(root, {}, (control) => Effect.flip(control.signOut(id)))

      expect(failure).toMatchObject({
        reason: 'AccountCheckFailed',
        message: 'Could not verify that this Claude account is signed out everywhere. Try again.',
      })

      expect((await readdir(root)).toSorted()).toEqual(['.default', '000000000000001-unchecked'])

      expect(await readFile(join(root, '.default'), 'utf8')).toBe(id)
    }),
)

test('clears the saved default when a repeated sign-out confirms that no copy remains', () =>
  withRoot(async (root) => {
    const id = stubId('gone@example.com')
    const unchecked = '000000000000001-unchecked'

    await mkdir(join(root, unchecked))

    await managedCopy(root, '000000000000002-verified', 'gone@example.com')

    await writeFile(join(root, '.default'), id)

    const reasons = await withControl(root, {}, (control) =>
      Effect.gen(function* () {
        const partial = yield* Effect.flip(control.signOut(id))

        yield* Effect.promise(() => writeFile(join(root, unchecked, 'stub-email'), ''))

        const repeated = yield* Effect.flip(control.signOut(id))

        return [partial.reason, repeated.reason]
      }),
    )

    expect(reasons).toEqual(['AccountCheckFailed', 'SignedOut'])

    expect(await readdir(root)).toEqual([unchecked])
  }))

test('stops the Claude login and removes its directory when sign-in is interrupted after the prompt', () =>
  withRoot(async (root) => {
    const pidFile = join(root, '..', `${root.split('/').at(-1)}-login.pid`)

    await withControl(root, { STUB_LOGIN_PID_FILE: pidFile }, (control) =>
      Effect.gen(function* () {
        const prompted = yield* Deferred.make<void>()

        const fiber = yield* Effect.forkChild(
          control.signIn(() => Deferred.succeed(prompted, undefined)),
        )

        yield* Deferred.await(prompted)

        yield* Fiber.interrupt(fiber)
      }),
    )

    const pid = Number(await readFile(pidFile, 'utf8'))

    await rm(pidFile, { force: true })

    expect(() => process.kill(pid, 0)).toThrow()

    expect(await readdir(root)).toEqual([])
  }))
