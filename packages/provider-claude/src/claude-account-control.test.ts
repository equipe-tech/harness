import { expect, test } from 'bun:test'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ModelProvider } from '@harness/agent-loop/model-provider'
import type { AccountSignInPrompt } from '@harness/agent-loop/model-provider'
import { Effect } from 'effect'

import { stubLayer } from './provider-claude.fixture.ts'

const labels = (accounts: ReadonlyArray<{ readonly label: string }>) =>
  accounts.map(({ label }) => label)

test('adds a Claude account in its own directory, makes it the default, and signs it out', async () => {
  const root = await mkdtemp(join(tmpdir(), 'harness-claude-control-'))

  try {
    const observed = await Effect.gen(function* () {
      const provider = yield* ModelProvider
      const [control] = provider.accountControls ?? []
      const list = provider.accounts?.() ?? Effect.succeed([])
      const prompts: Array<AccountSignInPrompt> = []

      if (control === undefined) {
        return yield* Effect.die('Missing Claude account control')
      }

      const added = yield* control.signIn((prompt) => Effect.sync(() => prompts.push(prompt)))
      const afterSignIn = labels(yield* list)

      yield* control.setDefault(added.id)

      const afterDefault = labels(yield* list)

      yield* control.signOut(added.id)

      return { added, prompts, afterSignIn, afterDefault, afterSignOut: labels(yield* list) }
    }).pipe(
      Effect.provide(
        stubLayer({
          accountsDirectory: root,
          env: { STUB_DEFAULT_EMAIL: 'first@example.com', STUB_LOGIN_EMAIL: 'added@example.com' },
        }),
      ),
      Effect.runPromise,
    )

    expect(observed).toMatchObject({
      added: { provider: 'Claude', label: 'added@example.com' },
      prompts: [{ url: 'https://claude.ai/oauth/authorize?stub=1' }],
      afterSignIn: ['first@example.com', 'added@example.com'],
      afterDefault: ['added@example.com', 'first@example.com'],
      afterSignOut: ['first@example.com'],
    })

    expect(await readdir(root)).toEqual(['.default'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('removes the new directory when the Claude sign-in does not finish', async () => {
  const root = await mkdtemp(join(tmpdir(), 'harness-claude-control-'))

  try {
    const failure = await Effect.gen(function* () {
      const [control] = (yield* ModelProvider).accountControls ?? []

      return yield* Effect.flip(control?.signIn(() => Effect.void) ?? Effect.die('Missing'))
    }).pipe(
      Effect.provide(stubLayer({ accountsDirectory: root, env: { STUB_DEFAULT_EMAIL: '' } })),
      Effect.runPromise,
    )

    expect(failure).toMatchObject({ reason: 'ProviderUnavailable' })

    expect(await readdir(root)).toEqual([])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
