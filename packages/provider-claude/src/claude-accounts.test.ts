import { beforeAll, expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { ModelProvider, modelRouterLayer } from '@harness/agent-loop/model-provider'
import { RunId } from '@harness/contracts/ids'
import {
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Option,
  PlatformError,
  Queue,
  Stream,
} from 'effect'
import type { Redacted } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { TestClock } from 'effect/testing'

import { makeClaudeAccounts } from './claude-accounts.ts'
import {
  assistant,
  readEvents,
  request,
  stubCommand,
  stubLayer,
  user,
} from './provider-claude.fixture.ts'
import { makeClaudeLayers } from './provider-claude.ts'

const inspect = Effect.fnUntraced(function* (
  status: string,
  exit: number,
  storage: 'absent' | 'added' | 'invalid' = 'absent',
) {
  const fs = yield* FileSystem.FileSystem
  const root = join(yield* fs.makeTempDirectoryScoped(), 'accounts')

  if (storage === 'added') {
    const directory = join(root, 'added')

    yield* fs.makeDirectory(directory, { recursive: true })

    yield* fs.writeFileString(join(directory, 'stub-email'), 'added@example.com')
  } else if (storage === 'invalid') {
    yield* fs.writeFileString(root, '')
  }

  const layer = stubLayer({
    accountsDirectory: root,
    env: {
      CLAUDE_CONFIG_DIR: undefined,
      STUB_AUTH_STATUS: status,
      STUB_AUTH_EXIT: String(exit),
    },
  })

  return yield* Effect.gen(function* () {
    const provider = yield* ModelProvider

    if (!provider.accounts || !provider.usageAccounts || !provider.probeUsage) {
      return yield* Effect.die('Missing account inspection')
    }

    const listed = yield* provider.accounts()
    const usage = yield* provider.usageAccounts

    const missing = yield* provider.probeUsage({
      provider: 'Claude',
      id: 'missing',
      label: 'missing@example.com',
    })

    return { listed, usage, missing }
  }).pipe(Effect.provide(modelRouterLayer([layer])))
}, Effect.scoped)

const scenarios = Effect.all(
  {
    failed: inspect('auth failed', 1),
    partial: inspect('auth failed', 1, 'added'),
    verified: inspect('{"loggedIn":false}', 1, 'added'),
    invalid: inspect('{"loggedIn":false}', 1, 'invalid'),
    malformed: inspect('not json', 0),
    unidentified: inspect('{"loggedIn":true}', 0),
    signedOut: inspect('{"loggedIn":false}', 1),
  },
  { concurrency: 3 },
)

let results: Effect.Success<typeof scenarios>

beforeAll(async () => {
  results = await scenarios.pipe(
    Effect.provide(BunServices.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
})

test('reports unavailable when the CLI runs but cannot verify the sign-in', () => {
  const unavailable = {
    accounts: [],
    issues: [{ provider: 'Claude', status: 'Unavailable', version: '2.1.332' }],
  } as const

  expect(results.failed.usage).toEqual(unavailable)
  expect(results.malformed.usage).toEqual(unavailable)
  expect(results.unidentified.usage).toEqual(unavailable)
  expect(results.invalid.usage).toEqual(unavailable)
})

test('retains verified accounts and marks an incomplete lookup unavailable through the router', () => {
  const accounts = [
    { provider: 'Claude', id: '6ac89bb9aacc5b7b3ef20059291457b6', label: 'added@example.com' },
  ] as const

  const discovered = [{ ...accounts[0], probe: expect.anything() }]

  expect(results.verified.usage).toEqual({ accounts: discovered, issues: [] })
  expect(results.partial.listed).toEqual(accounts)

  expect(results.partial.usage).toEqual({
    accounts: discovered,
    issues: [{ provider: 'Claude', status: 'Unavailable', version: '2.1.332' }],
  })

  expect(results.partial.missing.health.status).toBe('Unavailable')
})

test('accepts an explicit signed-out status even when the CLI exits nonzero', () => {
  expect(results.signedOut.usage).toEqual({
    accounts: [],
    issues: [{ provider: 'Claude', status: 'SignedOut', version: '2.1.332' }],
  })

  expect(results.signedOut.missing.health.status).toBe('SignedOut')
})

test('bounds launch checks across folders and serves the queue after spawn failures', () =>
  Effect.gen(function* () {
    const release = yield* Deferred.make<void>()
    let attempts = 0

    const spawner = ChildProcessSpawner.make(() =>
      Effect.gen(function* () {
        attempts++

        yield* Deferred.await(release)

        return yield* PlatformError.systemError({
          _tag: 'NotFound',
          module: 'ChildProcess',
          method: 'spawn',
        })
      }),
    )

    const forDirectory = yield* makeClaudeAccounts(
      spawner,
      yield* FileSystem.FileSystem,
      { command: 'claude', args: [], cwd: '/home', env: {}, cacheTtl: '1h' },
      '/accounts',
    )

    const check = (index: number) => Effect.flip(forDirectory(`/workspace/${index}`).bind)

    const first = yield* Effect.forkChild(check(0))

    yield* TestClock.adjust(0)

    const second = yield* Effect.forkChild(check(1))

    yield* TestClock.adjust(0)

    expect(attempts).toBe(2)

    const remaining = Array.from({ length: 18 }, (_, i) => check(i + 2))
    const pending = yield* Effect.forkChild(Effect.all(remaining, { concurrency: 'unbounded' }))

    yield* TestClock.adjust('1 second')

    expect(attempts).toBe(16)

    yield* Deferred.succeed(release, undefined)

    const failures = [
      yield* Fiber.join(first),
      yield* Fiber.join(second),
      ...(yield* Fiber.join(pending)),
    ]

    expect(attempts).toBe(20)
    expect(failures.map(({ reason }) => reason)).toEqual(Array(20).fill('ProviderUnavailable'))
  }).pipe(Effect.provide([BunServices.layer, TestClock.layer()]), Effect.runPromise))

test('checks each directory once per burst and never joins a sign-in check already in flight', async () => {
  const result = await Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const cwd = yield* fs.makeTempDirectoryScoped()
    const root = join(cwd, 'accounts')
    const email = join(root, 'other', 'stub-email')

    yield* fs.makeDirectory(join(root, 'other'), { recursive: true })

    yield* fs.writeFileString(email, 'other@example.com')

    const platform = yield* ChildProcessSpawner.ChildProcessSpawner
    const observed = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    let checks = 0
    let hold = false

    const spawner = ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        checks++

        const child = yield* platform.spawn(command)

        if (!hold) {
          return child
        }

        hold = false

        return ChildProcessSpawner.makeHandle({
          ...child,
          stdout: child.stdout.pipe(
            Stream.tap(() => Deferred.succeed(observed, undefined)),
            Stream.tap(() => Deferred.await(release)),
          ),
        })
      }),
    )

    const forDirectory = yield* makeClaudeAccounts(
      spawner,
      fs,
      {
        ...stubCommand,
        env: { CLAUDE_CONFIG_DIR: undefined, STUB_DEFAULT_EMAIL: 'one@example.com' },
        cwd,
        cacheTtl: '1h',
      },
      root,
    )

    const accounts = forDirectory(cwd)
    const [one, other] = yield* accounts.list()

    if (!one || !other) {
      return yield* Effect.die('Expected both sign-ins')
    }

    checks = 0

    const resolved = yield* Effect.forEach(
      [one, other, other, one, other, one],
      ({ id }) => accounts.find(id),
      { concurrency: 'unbounded' },
    )

    const burst = checks

    hold = true

    const pending = yield* Effect.forkChild(accounts.find(other.id))

    yield* Deferred.await(observed)

    yield* fs.writeFileString(email, 'changed@example.com')

    const current = yield* accounts.find(other.id)

    yield* Deferred.succeed(release, undefined)

    return {
      burst,
      labels: resolved.map((entry) => entry?.label),
      current,
      prior: (yield* Fiber.join(pending))?.label,
    }
  }).pipe(
    Effect.scoped,
    Effect.provide(BunServices.layer),
    Effect.timeout('10 seconds'),
    Effect.runPromise,
  )

  expect(result).toEqual({
    burst: 2,
    labels: [
      'one@example.com',
      'other@example.com',
      'other@example.com',
      'one@example.com',
      'other@example.com',
      'one@example.com',
    ],
    prior: 'other@example.com',
    current: undefined,
  })
})

const signIns = Effect.fnUntraced(function* (
  scenario: 'normal' | 'relative' | 'fallback' = 'normal',
) {
  const fs = yield* FileSystem.FileSystem
  const cwd = yield* fs.makeTempDirectoryScoped()
  const home = join(cwd, 'config')
  const platform = yield* ChildProcessSpawner.ChildProcessSpawner
  const config = join(home, '.claude.json')
  const checks: Array<string | Redacted.Redacted<string> | undefined> = []
  const launches: Array<string | Redacted.Redacted<string> | undefined> = []
  const hung = yield* Queue.unbounded<void>()
  const cli = { hang: false, missing: false }

  const signIn = (email: string) => fs.writeFileString(join(home, 'stub-email'), email)

  const record = (email: string) =>
    fs.writeFileString(
      config,
      JSON.stringify({ oauthAccount: { emailAddress: email, organizationUuid: 'stub-org' } }),
    )

  yield* fs.makeDirectory(home)

  yield* signIn('one@example.com')

  yield* record('one@example.com')

  const spawner = ChildProcessSpawner.make((command) => {
    if (ChildProcess.isStandardCommand(command)) {
      const directory = command.options.env?.CLAUDE_CONFIG_DIR

      if (command.args.includes('status')) {
        checks.push(directory)

        if (cli.hang) {
          return Effect.andThen(Queue.offer(hung, undefined), Effect.never)
        }
      } else if (command.args.includes('stream-json')) {
        launches.push(directory)

        if (scenario === 'fallback' && launches.length === 2) {
          return Effect.andThen(signIn('other@example.com'), platform.spawn(command))
        }
      }
    }

    return cli.missing
      ? Effect.fail(
          PlatformError.systemError({ _tag: 'NotFound', module: 'ChildProcess', method: 'spawn' }),
        )
      : platform.spawn(command)
  })

  const layers = yield* makeClaudeLayers({
    ...stubCommand,
    cwd,
    accountsDirectory: join(cwd, 'accounts'),
    env: {
      CLAUDE_CONFIG_DIR: scenario === 'relative' ? 'config' : home,
      STUB_REFUSE_IMPORT: scenario === 'fallback' ? '1' : '0',
    },
  }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner))

  const context = yield* Layer.build(layers())

  const run = (input: ReturnType<typeof request>) =>
    Effect.provideContext(readEvents(input), context)

  const first = request([user('follow-up')])
  const [bound] = yield* run(first)

  if (bound?._tag !== 'AccountBound') {
    return yield* Effect.die('Expected a signed-in account')
  }

  const next = (prior: typeof first, turn: number) =>
    request(
      [
        ...prior.messages,
        assistant(prior, [{ _tag: 'AssistantText', text: `turn ${turn}` }]),
        user('follow-up'),
      ],
      { account: Option.some(bound.account) },
    )

  return {
    fs,
    config,
    home,
    checks,
    launches,
    cli,
    hung,
    signIn,
    record,
    run,
    next,
    follow: next(first, 1),
  }
})

test('only a live continuation of the same run can reuse a matching record in the CLI directory', () =>
  Effect.gen(function* () {
    const { run, follow, next, home, checks, launches } = yield* signIns('relative')

    yield* run(follow)

    expect(checks).toEqual([home])
    expect(launches).toEqual([home])

    yield* run({ ...next(follow, 2), runId: RunId.make('second') })

    expect(checks).toEqual([home, home])
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise))

test('the CLI decides whether a conflicting or unreadable record means the account changed', () =>
  Effect.gen(function* () {
    const { run, follow, next, record, checks, launches, fs, config, signIn } = yield* signIns()

    yield* record('other@example.com')

    expect(yield* run(follow)).toContainEqual(
      expect.objectContaining({
        _tag: 'ItemClosed',
        item: { _tag: 'AssistantText', text: 'turn 2' },
      }),
    )

    expect(checks).toHaveLength(2)

    yield* fs.writeFileString(config, '{')

    const third = next(follow, 2)

    yield* run(third)

    expect(checks).toHaveLength(3)

    yield* signIn('other@example.com')

    yield* record('other@example.com')

    expect((yield* Effect.flip(run(next(third, 3)))).reason).toBe('AccountChanged')
    expect(launches).toHaveLength(1)
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise))

test('a replacement process cannot replay history on a different sign-in behind a stale record', () =>
  Effect.gen(function* () {
    const { run, follow, launches, signIn } = yield* signIns()

    yield* signIn('other@example.com')

    const replacement = { ...follow, systemPrompt: 'Changed instructions' }

    expect(yield* Effect.result(run(replacement))).toMatchObject({
      failure: { reason: 'AccountChanged' },
    })

    expect(launches).toHaveLength(1)
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise))

test('a rejected import rechecks the sign-in before a labeled replay', () =>
  Effect.gen(function* () {
    const { run, follow, launches } = yield* signIns('fallback')
    const replacement = { ...follow, systemPrompt: 'Changed instructions' }

    expect(yield* Effect.result(run(replacement))).toMatchObject({
      failure: { reason: 'AccountChanged' },
    })

    expect(launches).toHaveLength(2)
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise))

test('a missing CLI stays unavailable when a confirmed run loses its account record', () =>
  Effect.gen(function* () {
    const { fs, config, cli, run, follow } = yield* signIns()

    yield* fs.remove(config)

    cli.missing = true

    expect((yield* Effect.flip(run(follow))).reason).toBe('ProviderUnavailable')
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise))

test('a failed recheck invalidates a live confirmation even if the matching record returns', () =>
  Effect.gen(function* () {
    const { cli, hung, run, follow, next, fs, config, record, signIn } = yield* signIns()

    cli.hang = true

    yield* run(follow)

    yield* fs.remove(config)

    const third = next(follow, 2)
    const slow = yield* run(third).pipe(Effect.flip, Effect.forkChild)

    const expire = Queue.take(hung).pipe(
      Effect.andThen(TestClock.adjust(0)),
      Effect.andThen(TestClock.adjust('10 seconds')),
      Effect.forever,
    )

    const failure = yield* Effect.raceFirst(Fiber.join(slow), expire)

    expect(failure.reason).toBe('AccountCheckFailed')

    cli.hang = false

    yield* record('one@example.com')

    yield* signIn('other@example.com')

    expect(yield* Effect.result(run(third))).toMatchObject({
      failure: { reason: 'AccountChanged' },
    })
  }).pipe(Effect.scoped, Effect.provide([BunServices.layer, TestClock.layer()]), Effect.runPromise))
