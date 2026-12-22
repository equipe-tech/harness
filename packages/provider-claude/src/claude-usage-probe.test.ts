import { beforeAll, expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { ModelProvider } from '@harness/agent-loop/model-provider'
import { Deferred, Effect, Fiber, FileSystem, Layer, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { TestClock } from 'effect/testing'

import { stubLayer } from './provider-claude.fixture.ts'

const holdResponse = (started: Deferred.Deferred<ChildProcessSpawner.ChildProcessHandle>) =>
  Layer.effect(
    ChildProcessSpawner.ChildProcessSpawner,
    Effect.map(ChildProcessSpawner.ChildProcessSpawner, (spawner) =>
      ChildProcessSpawner.make((command) =>
        spawner.spawn(command).pipe(
          Effect.map((child) => {
            if (!ChildProcess.isStandardCommand(command) || !command.args.includes('stream-json')) {
              return child
            }

            return ChildProcessSpawner.makeHandle({
              ...child,
              stdout: child.stdout.pipe(
                Stream.tap(() =>
                  Deferred.succeed(started, child).pipe(Effect.andThen(Effect.never)),
                ),
              ),
            })
          }),
        ),
      ),
    ),
  ).pipe(Layer.provideMerge(BunServices.layer))

const signInChanges = new Map<string, readonly [string, string]>([
  ['before', ['stub-email', 'other@example.com']],
  ['busy', ['stub-email', 'other@example.com']],
  ['unnamed', ['stub-org', 'moved']],
  ['renamed', ['stub-org', 'moved']],
])

const stubProvider = Effect.fnUntraced(function* (mode: string) {
  const fs = yield* FileSystem.FileSystem
  const root = yield* fs.makeTempDirectoryScoped()
  const directory = join(root, 'added')
  const email = join(directory, 'stub-email')
  const log = join(root, 'requests')
  const version = join(root, 'version')
  const started = yield* Deferred.make<ChildProcessSpawner.ChildProcessHandle>()

  yield* fs.makeDirectory(directory)

  yield* fs.writeFileString(email, 'added@example.com')

  yield* fs.writeFileString(log, '')

  yield* fs.writeFileString(version, mode === 'old' ? '2.1.264' : '2.1.346')

  const platform = mode === 'timeout' ? holdResponse(started) : BunServices.layer

  const layer = stubLayer(
    {
      accountsDirectory: root,
      env: {
        CLAUDE_CONFIG_DIR: undefined,
        STUB_DEFAULT_EMAIL: 'default@example.com',
        STUB_VERSION_FILE: version,
        STUB_PROBE: mode,
        STUB_LOG: log,
        ANTHROPIC_API_KEY: 'secret',
        ANTHROPIC_BASE_URL: 'secret',
        CLAUDE_CODE_OAUTH_TOKEN: 'secret',
        CLAUDE_CODE_USE_VERTEX: '1',
      },
    },
    platform,
  )

  return { fs, directory, log, version, started, layer }
})

const signedIn = Effect.gen(function* () {
  const provider = yield* ModelProvider
  const list = yield* provider.accounts?.() ?? Effect.succeed([])
  const account = list.find(({ label }) => label === 'added@example.com')
  const probe = provider.probeUsage

  if (!account || !probe) {
    return yield* Effect.die('Missing Claude account or usage probe')
  }

  return () => probe(account)
})

const scenario = Effect.fnUntraced(function* (mode: string) {
  const { fs, directory, log, started, layer } = yield* stubProvider(mode)

  return yield* Effect.gen(function* () {
    const probeUsage = yield* signedIn

    const change = signInChanges.get(mode)

    if (change) {
      yield* fs.writeFileString(join(directory, change[0]), change[1])
    }

    const probe = yield* probeUsage().pipe(Effect.forkChild)

    const held = mode === 'timeout' ? yield* Deferred.await(started) : undefined

    if (held) {
      yield* TestClock.adjust('15 seconds')
    }

    const report = yield* Fiber.join(probe)
    const running = held ? yield* held.isRunning : undefined
    const requests = yield* fs.readFileString(log)

    return { report, running, directory, requests }
  }).pipe(Effect.provide(layer), Effect.provide(TestClock.layer()))
}, Effect.scoped)

const versionCache = Effect.gen(function* () {
  const { fs, version, layer } = yield* stubProvider('ready')

  return yield* Effect.gen(function* () {
    const probeUsage = yield* signedIn
    const first = yield* probeUsage()

    yield* fs.writeFileString(version, '2.1.264')

    yield* TestClock.adjust('9 minutes')

    const cached = yield* probeUsage()

    yield* TestClock.adjust('2 minutes')

    const expired = yield* probeUsage()

    return [first, cached, expired].map(({ health }) => [health.status, health.version])
  }).pipe(Effect.provide(layer), Effect.provide(TestClock.layer()))
}).pipe(Effect.scoped)

const scenarios = Effect.all(
  {
    ready: scenario('ready'),
    changed: scenario('switch'),
    before: scenario('before'),
    wrong: scenario('wrong'),
    org: scenario('org'),
    unnamed: scenario('unnamed'),
    renamed: scenario('renamed'),
    timeout: scenario('timeout'),
    old: scenario('old'),
    limited: scenario('limited'),
    busy: scenario('busy'),
    broken: scenario('broken'),
    cache: versionCache,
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

test('probes only the selected config with two non-prompt control requests and no ambient auth overrides', () => {
  const { directory, requests, report } = results.ready

  expect(requests.trim().split('\n')).toEqual([
    JSON.stringify({
      directory,
      overrides: [],
      settings: '{"disableAllHooks":true}',
      sources: '',
      tools: '',
      input: 'stream-json',
      output: 'stream-json',
      persistent: false,
      mcp: false,
    }),
    '{"subtype":"initialize"}',
    '{"subtype":"get_usage","skip_behaviors":true}',
  ])

  expect(report).toEqual({
    windows: [
      { window: 'five_hour', usedPercent: 1, resetsAt: 1_798_761_600_000, observedAt: 0 },
      { window: 'seven_day', usedPercent: 62, resetsAt: 1_798_761_600_123, observedAt: 0 },
      { window: 'seven_day_fable', usedPercent: 100, resetsAt: 1_798_761_600_000, observedAt: 0 },
    ],
    health: {
      status: 'Ready',
      version: '2.1.346',
      checkedAt: 0,
      plan: 'max',
      models: [
        { id: 'claude-opus-5-6', thinkingLevels: ['low', 'high'] },
        { id: 'claude-sonnet-5-6', thinkingLevels: ['medium'] },
      ],
    },
  })
})

test('rejects a stale cached identity or a mismatched initialize before get_usage', () => {
  expect(results.before.requests).toContain('initialize')
  expect(results.before.requests).not.toContain('get_usage')
  expect(results.before.report.health.status).toBe('SignedOut')
  expect(results.wrong.requests).not.toContain('get_usage')
  expect(results.wrong.report.health.status).toBe('SignedOut')
})

test('rejects another organization before get_usage unless initialize names its ID', () => {
  for (const { requests, report } of [results.org, results.unnamed, results.renamed]) {
    expect(requests).toContain('initialize')
    expect(requests).not.toContain('get_usage')
    expect(report.health.status).toBe('SignedOut')
  }
})

test('discards every account-specific field when the config changes during get_usage', () => {
  expect(results.changed.requests).toContain('get_usage')

  expect(results.changed.report).toEqual({
    health: { status: 'SignedOut', version: '2.1.346', checkedAt: 0 },
    windows: [],
  })
})

test('reaps a stalled probe at the deadline before returning an unavailable report', () => {
  expect(results.timeout.running).toBe(false)

  expect(results.timeout.report).toEqual({
    windows: [],
    health: { status: 'Unavailable', checkedAt: 15_000 },
  })
})

test('reports an incompatible version without opening a control session', () => {
  expect(results.old.requests).toBe('')

  expect(results.old.report).toEqual({
    windows: [],
    health: { status: 'Incompatible', version: '2.1.264', checkedAt: 0 },
  })
})

test('translates matched control failures and malformed output without exposing either payload', () => {
  expect(results.limited.report).toEqual({
    windows: [],
    health: { status: 'RateLimited', version: '2.1.346', checkedAt: 0 },
  })

  expect(results.broken.report).toEqual({
    windows: [],
    health: { status: 'Unavailable', version: '2.1.346', checkedAt: 0 },
  })
})

test('a rate limit from another sign-in never starts backoff for the requested account', () => {
  expect(results.busy.report).toEqual({
    windows: [],
    health: { status: 'SignedOut', version: '2.1.346', checkedAt: 0 },
  })
})

test('reuses a compatible CLI version for ten minutes, then rejects a downgraded CLI', () => {
  expect(results.cache).toEqual([
    ['Ready', '2.1.346'],
    ['Ready', '2.1.346'],
    ['Incompatible', '2.1.264'],
  ])
})
