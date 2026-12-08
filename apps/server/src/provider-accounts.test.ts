import { expect, test } from 'bun:test'

import { ProviderError } from '@harness/agent-loop/model-provider'
import type { ProviderAccountControl } from '@harness/agent-loop/model-provider'
import { Effect, Semaphore, Stream } from 'effect'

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

test('releases the provider sign-in when the stream closes after its prompt', async () => {
  const observed = await Effect.gen(function* () {
    const login = yield* Semaphore.make(1)
    const attempts: Array<string> = []

    const signIn: ProviderAccountControl['signIn'] = (onPrompt) =>
      login.withPermit(
        Effect.gen(function* () {
          const attempt = attempts.length === 0 ? 'abandoned' : 'finished'

          attempts.push(attempt)

          yield* onPrompt({ url: `https://auth.example/${attempt}` })

          if (attempt === 'abandoned') {
            return yield* Effect.never
          }

          return { provider: 'Codex' as const, id: 'work', label: 'work@example.com' }
        }),
      )

    return yield* Effect.gen(function* () {
      const accounts = yield* ProviderAccounts
      const abandoned = yield* Stream.runCollect(accounts.add('Codex').pipe(Stream.take(1)))
      const finished = yield* Stream.runCollect(accounts.add('Codex'))

      return { abandoned, finished, attempts }
    }).pipe(Effect.provide(ProviderAccounts.fromControls([control(signIn)])))
  }).pipe(Effect.timeout('5 seconds'), Effect.runPromise)

  expect(observed).toEqual({
    abandoned: [{ _tag: 'Prompted', url: 'https://auth.example/abandoned' }],
    finished: [
      { _tag: 'Prompted', url: 'https://auth.example/finished' },
      { _tag: 'SignedIn', account: { provider: 'Codex', id: 'work', label: 'work@example.com' } },
    ],
    attempts: ['abandoned', 'finished'],
  })
})
