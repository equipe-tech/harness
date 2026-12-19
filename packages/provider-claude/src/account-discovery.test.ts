import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { BunServices } from '@effect/platform-bun'
import { ModelProvider } from '@harness/agent-loop/model-provider'
import { Context, Effect, FileSystem, Layer, Option, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { TestClock } from 'effect/testing'

import { request, user } from './provider-claude.fixture.ts'
import { makeClaudeLayers } from './provider-claude.ts'

const installation = Effect.fnUntraced(function* (email = 'home@example.com') {
  const fs = yield* FileSystem.FileSystem
  const home = yield* fs.makeTempDirectoryScoped()
  const first = join(home, 'first')
  const second = join(home, 'second')
  const root = join(home, 'accounts')
  const platform = yield* ChildProcessSpawner.ChildProcessSpawner
  const checks: Array<string | undefined> = []
  const launches: Array<string | undefined> = []

  yield* fs.makeDirectory(first)

  yield* fs.makeDirectory(second)

  const spawner = ChildProcessSpawner.make((command) => {
    if (ChildProcess.isStandardCommand(command)) {
      const { cwd } = command.options

      if (command.args.includes('status')) {
        checks.push(cwd)

        if (cwd === second) {
          return platform.spawn(
            ChildProcess.make(command.command, command.args, {
              ...command.options,
              env: { ...command.options.env, STUB_DEFAULT_EMAIL: 'other@example.com' },
            }),
          )
        }
      } else if (command.args.includes('stream-json')) {
        launches.push(cwd)
      }
    }

    return platform.spawn(command)
  })

  const layers = yield* makeClaudeLayers({
    cwd: home,
    accountsDirectory: root,
    command: process.execPath,
    args: [fileURLToPath(new URL('./claude-stub.fixture.ts', import.meta.url))],
    env: { CLAUDE_CONFIG_DIR: undefined, STUB_DEFAULT_EMAIL: email },
  }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner))

  const at = (cwd: string) =>
    Effect.map(Layer.build(layers(cwd)), (context) => Context.get(context, ModelProvider))

  return { home, root, first, second, checks, launches, at }
})

const list = (provider: ModelProvider['Service']) =>
  provider.accounts?.() ?? Effect.die('Missing Claude account list')

test('shares discovery across folders but verifies a bound request in the launching folder', () =>
  Effect.gen(function* () {
    const { home, first, second, checks, launches, at } = yield* installation()
    const a = yield* at(first)
    const b = yield* at(second)

    const [[account], other] = yield* Effect.all([list(a), list(b)], { concurrency: 2 })

    if (!account) {
      return yield* Effect.die('Expected a Claude sign-in')
    }

    expect(checks).toEqual([home])
    expect(other).toEqual([account])

    const bound = request([user('follow-up')], { account: Option.some(account.id) })

    yield* Stream.runDrain(a.stream(bound))

    const result = yield* Effect.result(Stream.runDrain(b.stream(bound)))

    expect(launches).toEqual([first])
    expect(result._tag === 'Failure' && result.failure.reason).toBe('AccountChanged')
    expect(checks).toEqual([home, first, second, second])
    expect(yield* list(a)).toEqual([account])
    expect(checks.at(-1)).toBe(home)
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise))

test('reuses a verified empty list and still binds a new local sign-in at launch', () =>
  Effect.gen(function* () {
    const { home, first, second, checks, at } = yield* installation('')
    const a = yield* at(first)
    const b = yield* at(second)

    expect(yield* list(a)).toEqual([])
    expect(yield* list(b)).toEqual([])

    const [bound] = yield* Stream.runCollect(b.stream(request([user('follow-up')])))

    expect(bound).toEqual({ _tag: 'AccountBound', account: 'fc22dad3c532dc5599c03b172635e926' })
    expect(checks).toEqual([home, second])
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise))

test('retries incomplete discovery and refreshes other folders on expiry and sign-out', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const { home, root, first, second, at } = yield* installation()
    const server = yield* at(home)
    const a = yield* at(first)
    const b = yield* at(second)
    const [control] = server.accountControls ?? []
    const added = join(root, 'added')
    const email = join(added, 'stub-email')

    const labels = (provider: ModelProvider['Service']) =>
      Effect.map(list(provider), (accounts) => accounts.map(({ label }) => label))

    yield* fs.makeDirectory(added, { recursive: true })

    expect(yield* labels(a)).toEqual(['home@example.com'])

    yield* fs.writeFileString(email, 'added@example.com')

    expect(yield* labels(a)).toEqual(['home@example.com', 'added@example.com'])

    yield* fs.writeFileString(email, 'replacement@example.com')

    expect(yield* labels(b)).toEqual(['home@example.com', 'added@example.com'])

    yield* TestClock.adjust('30 seconds')

    const [, replacement] = yield* list(b)

    if (!control || !replacement) {
      return yield* Effect.die('Expected both Claude accounts')
    }

    expect(replacement.label).toBe('replacement@example.com')

    yield* control.setDefault(replacement.id)

    expect(yield* labels(a)).toEqual(['replacement@example.com', 'home@example.com'])

    yield* control.signOut(replacement.id)

    expect(yield* labels(b)).toEqual(['home@example.com'])
  }).pipe(Effect.scoped, Effect.provide([BunServices.layer, TestClock.layer()]), Effect.runPromise))
