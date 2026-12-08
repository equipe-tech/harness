import { expect, test } from 'bun:test'

import { ProviderError } from '@harness/agent-loop/model-provider'
import type { ProviderAccountControl } from '@harness/agent-loop/model-provider'
import { Effect, Stream } from 'effect'

import { ProviderAccounts } from './provider-accounts.ts'

const control = (signIn: ProviderAccountControl['signIn']): ProviderAccountControl => ({
  provider: 'Codex',
  signIn,
  setDefault: () => Effect.void,
  signOut: () => Effect.fail(new ProviderError({ reason: 'SignedOut', message: 'gone' })),
})

const addAccount = (signIn: ProviderAccountControl['signIn']) =>
  Effect.gen(function* () {
    const accounts = yield* ProviderAccounts

    const signedIn = yield* Stream.runCollect(accounts.add('Codex')).pipe(
      Effect.match({ onSuccess: (events) => events, onFailure: ({ reason }) => reason }),
    )

    const missing = yield* Stream.runCollect(accounts.add('Claude')).pipe(Effect.flip)

    const removed = yield* accounts
      .signOut({ provider: 'Codex', account: 'gone' })
      .pipe(Effect.flip)

    return { signedIn, missing: missing.reason, removed: removed.reason }
  }).pipe(Effect.provide(ProviderAccounts.fromControls([control(signIn)])), Effect.runPromise)

test('streams the sign-in page and then the new account', async () => {
  const observed = await addAccount((onPrompt) =>
    onPrompt({ url: 'https://auth.example/authorize', code: 'ABCD-1234' }).pipe(
      Effect.as({ provider: 'Codex' as const, id: 'work', label: 'work@example.com' }),
    ),
  )

  expect(observed).toEqual({
    signedIn: [
      { _tag: 'Prompted', url: 'https://auth.example/authorize', code: 'ABCD-1234' },
      { _tag: 'SignedIn', account: { provider: 'Codex', id: 'work', label: 'work@example.com' } },
    ],
    missing: 'NotFound',
    removed: 'NotFound',
  })
})

test('ends the sign-in stream with Unavailable when the provider sign-in fails', async () => {
  const observed = await addAccount(() =>
    Effect.fail(new ProviderError({ reason: 'ProviderUnavailable', message: 'closed' })),
  )

  expect(observed.signedIn).toBe('Unavailable')
})
