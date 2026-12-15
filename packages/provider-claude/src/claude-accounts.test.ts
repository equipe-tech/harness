import { beforeAll, expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { ModelProvider, modelRouterLayer } from '@harness/agent-loop/model-provider'
import { Effect, FileSystem } from 'effect'

import { stubLayer } from './provider-claude.fixture.ts'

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

  expect(results.verified.usage).toEqual({ accounts, issues: [] })
  expect(results.partial.listed).toEqual(accounts)

  expect(results.partial.usage).toEqual({
    accounts,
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
