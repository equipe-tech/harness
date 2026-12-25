import { expect, test } from 'bun:test'

import {
  Cause,
  DateTime,
  Deferred,
  Effect,
  Equal,
  Exit,
  Fiber,
  Layer,
  Option,
  Redacted,
  Result,
} from 'effect'
import { TestClock } from 'effect/testing'

import {
  accessToken,
  accountId,
  authLayer,
  entry,
  form,
  nextRefresh,
  oldAccess,
  oldRefresh,
  otherAccess,
  otherAccountId,
  run,
  tokenResponse,
  unexpected,
} from './chatgpt-auth.fixture.ts'
import { ChatGptAuth } from './chatgpt-auth.ts'
import {
  ChatGptCredential,
  CredentialStore,
  memoryVault,
  StoreUnavailable,
} from './credential-store.ts'

const renewalScenario = () =>
  run(
    Effect.gen(function* () {
      const requests: Array<Record<string, string>> = []

      const layer = authLayer(
        (request) =>
          Effect.sync(() => {
            requests.push(form(request))

            return tokenResponse()
          }),
        CredentialStore.layerMemory(entry),
      )

      return yield* Effect.gen(function* () {
        const auth = yield* ChatGptAuth
        const store = yield* CredentialStore
        const fresh = yield* auth.credential
        const callsWhileFresh = requests.length

        yield* TestClock.adjust('61 seconds')

        const nearExpiry = yield* auth.status
        const callsAfterStatus = requests.length
        const renewed = yield* auth.credential
        const saved = yield* store.get(accountId)

        return {
          fresh,
          callsWhileFresh,
          nearExpiry,
          callsAfterStatus,
          renewed,
          saved,
          requests,
        }
      }).pipe(Effect.provide(layer))
    }),
  )

test('returns a fresh token without a refresh and keeps status read-only near expiry', async () => {
  const renewal = await renewalScenario()

  expect(renewal.fresh).toEqual({ accountId, accessToken: Redacted.make(oldAccess) })
  expect(renewal.callsWhileFresh).toBe(0)

  expect(renewal.nearExpiry).toEqual({
    _tag: 'SignedIn',
    accountId,
    expiresAt: DateTime.makeUnsafe(120_000),
  })

  expect(renewal.callsAfterStatus).toBe(0)
})

test('refreshes a still-valid token near expiry and stores its replacement', async () => {
  const renewal = await renewalScenario()

  expect(renewal.requests).toEqual([
    {
      client_id: 'app_EMoamEEZ73f0CkXaXp7hrann',
      grant_type: 'refresh_token',
      refresh_token: oldRefresh,
    },
  ])

  expect(renewal.renewed).toEqual({ accountId, accessToken: Redacted.make(accessToken) })

  expect(Option.getOrUndefined(renewal.saved)).toMatchObject({
    expiresAt: DateTime.makeUnsafe(661_000),
    refreshToken: Redacted.make(nextRefresh),
  })
})

const together = (response: () => Response) =>
  run(
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>()
      const complete = yield* Deferred.make<void>()
      let requests = 0

      const layer = authLayer(
        Effect.fn(function* () {
          requests += 1

          yield* Deferred.succeed(entered, undefined)

          yield* Deferred.await(complete)

          return response()
        }),
        CredentialStore.layerMemory(entry),
      )

      return yield* Effect.gen(function* () {
        const auth = yield* ChatGptAuth

        yield* TestClock.setTime(120_000)

        const first = yield* auth.credential.pipe(
          Effect.exit,
          Effect.forkChild({ startImmediately: true }),
        )

        yield* Deferred.await(entered)

        const second = yield* auth.credential.pipe(
          Effect.exit,
          Effect.forkChild({ startImmediately: true }),
        )

        const third = yield* auth.credential.pipe(
          Effect.exit,
          Effect.forkChild({ startImmediately: true }),
        )

        yield* Deferred.succeed(complete, undefined)

        const results = yield* Effect.all([
          Fiber.join(first),
          Fiber.join(second),
          Fiber.join(third),
        ])

        return { results, requests, status: yield* auth.status }
      }).pipe(Effect.provide(layer))
    }),
  )

const describeError = (result: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(result) ? Cause.pretty(result.cause) : ''

test('shares a malformed refresh failure, preserves the credential, and redacts diagnostics', async () => {
  const malformed = await together(() =>
    Response.json({ access_token: oldAccess, refresh_token: oldRefresh, expires_in: oldRefresh }),
  )

  const failure = Option.some({ _tag: 'RefreshFailed', reason: 'InvalidResponse' })

  const errors = malformed.results.map((result) =>
    Exit.isFailure(result) ? Cause.findErrorOption(result.cause) : Option.none(),
  )

  const diagnostics = malformed.results.map(describeError).join('\n')

  expect(malformed.requests).toBe(1)
  expect(errors).toMatchObject([failure, failure, failure])

  expect(malformed.status).toEqual({
    _tag: 'SignedIn',
    accountId,
    expiresAt: DateTime.makeUnsafe(120_000),
  })

  expect(diagnostics).not.toContain(oldAccess)
  expect(diagnostics).not.toContain(oldRefresh)
})

const rejectRefresh = () =>
  run(
    Effect.gen(function* () {
      const auth = yield* ChatGptAuth

      yield* TestClock.setTime(120_000)

      const denied = yield* Effect.flip(auth.credential)
      const later = yield* Effect.flip(auth.credential)

      return { denied, later, status: yield* auth.status }
    }).pipe(
      Effect.provide(
        authLayer(
          () =>
            Effect.sync(() =>
              Response.json({ error: 'invalid_grant', description: oldRefresh }, { status: 401 }),
            ),
          CredentialStore.layerMemory(entry),
        ),
      ),
    ),
  )

test('removes the credential after the server rejects a refresh', async () => {
  const rejected = await rejectRefresh()

  expect(rejected.denied).toMatchObject({ _tag: 'SignedOut', reason: 'RefreshRejected' })
  expect(rejected.later).toMatchObject({ _tag: 'SignedOut', reason: 'NoCredential' })
  expect(rejected.status).toEqual({ _tag: 'SignedOut' })
})

test.each([
  [400, 'changed format', () => Response.json({ message: 'invalid_grant' }, { status: 400 })],
  [401, 'client error', () => Response.json({ error: 'invalid_client' }, { status: 401 })],
  [403, 'edge challenge', () => new Response('<html>challenge</html>', { status: 403 })],
  [503, 'service outage', () => new Response(null, { status: 503 })],
] as const)(
  'preserves the saved credential after HTTP %i (%s)',
  async (_status, _case, response) => {
    const outcome = await run(
      Effect.gen(function* () {
        const auth = yield* ChatGptAuth
        const store = yield* CredentialStore
        const before = yield* store.get(accountId)

        yield* TestClock.setTime(120_000)

        return {
          error: yield* Effect.flip(auth.credential),
          before,
          after: yield* store.get(accountId),
        }
      }).pipe(
        Effect.provide(authLayer(() => Effect.sync(response), CredentialStore.layerMemory(entry))),
      ),
    )

    expect(outcome.error).toMatchObject({ _tag: 'RefreshFailed', reason: 'UnexpectedStatus' })
    expect(outcome.after).toEqual(outcome.before)
  },
)

const replacementCredential = ChatGptCredential.make({
  accountId,
  accessToken: Redacted.make(accessToken),
  refreshToken: Redacted.make(nextRefresh),
  expiresAt: DateTime.makeUnsafe(20_000),
})

const recoverAccess = (
  respond: () => Effect.Effect<Response>,
  beforeRefresh: (
    store: typeof CredentialStore.Service,
  ) => Effect.Effect<void, StoreUnavailable> = () => Effect.void,
) =>
  run(
    Effect.gen(function* () {
      const store = yield* CredentialStore

      const layer = authLayer(respond, Layer.succeed(CredentialStore, store))

      return yield* Effect.gen(function* () {
        const auth = yield* ChatGptAuth
        const initial = yield* auth.credential
        const before = yield* store.get(accountId)

        yield* beforeRefresh(store)

        const result = yield* auth.refreshRejectedAccess(initial).pipe(Effect.result)

        return {
          result,
          before,
          after: yield* store.get(accountId),
          other: yield* store.get(otherAccountId),
          accounts: yield* store.accounts,
        }
      }).pipe(Effect.provide(layer))
    }).pipe(Effect.provide(CredentialStore.layerMemory(entry))),
  )

const otherCredential = ChatGptCredential.make({
  accountId: otherAccountId,
  accessToken: Redacted.make(otherAccess),
  refreshToken: Redacted.make('other-refresh'),
  expiresAt: DateTime.makeUnsafe(600_000),
})

test('refreshes the rejected account when another account signs in before 401 recovery', async () => {
  const observed = await recoverAccess(
    () => Effect.succeed(tokenResponse()),
    (store) => store.set(otherCredential),
  )

  expect(
    Result.map(observed.result, (access) => [access.accountId, Redacted.value(access.accessToken)]),
  ).toEqual(Result.succeed([accountId, accessToken]))

  expect(observed.accounts).toEqual([accountId, otherAccountId])
  expect(observed.other).toEqual(Option.some(otherCredential))
})

test('reuses a fresh same-account credential saved before 401 recovery without a refresh grant', async () => {
  const replacement = ChatGptCredential.make({
    ...replacementCredential,
    expiresAt: DateTime.makeUnsafe(600_000),
  })

  const observed = await recoverAccess(unexpected, (store) => store.set(replacement))

  expect(
    Result.map(observed.result, (access) => [access.accountId, Redacted.value(access.accessToken)]),
  ).toEqual(Result.succeed([accountId, accessToken]))

  expect(Equal.equals(observed.after, Option.some(replacement))).toBe(true)
})

test('does not save a refresh response for a different account after a 401', async () => {
  const observed = await recoverAccess(() =>
    Effect.succeed(
      Response.json({ access_token: otherAccess, refresh_token: nextRefresh, expires_in: 600 }),
    ),
  )

  expect(observed.result).toMatchObject({
    _tag: 'Failure',
    failure: { _tag: 'RefreshFailed', reason: 'AccountChanged' },
  })

  expect(observed.after).toEqual(observed.before)
  expect(observed.accounts).toEqual([accountId])
})

test('returns the same-account replacement another process saved before refresh rejection', async () => {
  const replacement = ChatGptCredential.make({
    accessToken: Redacted.make('other-access'),
    refreshToken: Redacted.make('other-refresh'),
    expiresAt: DateTime.makeUnsafe(600_000),
    accountId,
  })

  const outcome = await run(
    Effect.gen(function* () {
      const store = yield* CredentialStore

      const layer = authLayer(
        () =>
          store
            .set(replacement)
            .pipe(
              Effect.orDie,
              Effect.as(
                Response.json({ error: { code: 'refresh_token_reused' } }, { status: 401 }),
              ),
            ),
        Layer.succeed(CredentialStore, store),
      )

      yield* TestClock.setTime(120_000)

      return yield* Effect.gen(function* () {
        const auth = yield* ChatGptAuth

        return { access: yield* auth.credential, saved: yield* store.get(accountId) }
      }).pipe(Effect.provide(layer))
    }).pipe(Effect.provide(CredentialStore.layerMemory(entry))),
  )

  expect(outcome.access).toMatchObject({ accountId })
  expect(Redacted.value(outcome.access.accessToken)).toBe('other-access')
  expect(outcome.saved).toEqual(Option.some(replacement))
})

test('resolves each saved account separately and signs out of one account', async () => {
  const outcome = await run(
    Effect.gen(function* () {
      const store = yield* CredentialStore

      yield* store.set(otherCredential)

      const auth = yield* ChatGptAuth
      const first = yield* auth.accountCredential(accountId)
      const second = yield* auth.accountCredential(otherAccountId)

      yield* auth.setDefault(otherAccountId)

      const defaulted = yield* auth.credential

      yield* auth.signOut(otherAccountId)

      return {
        first: first.accountId,
        second: second.accountId,
        defaulted: defaulted.accountId,
        remaining: (yield* auth.accounts).map((account) => account.accountId),
        removed: yield* Effect.flip(auth.accountCredential(otherAccountId)),
      }
    }).pipe(Effect.provide(authLayer(unexpected, CredentialStore.layerMemory(entry)))),
  )

  expect(outcome).toMatchObject({
    first: accountId,
    second: otherAccountId,
    defaulted: otherAccountId,
    remaining: [accountId],
    removed: { _tag: 'SignedOut', reason: 'NoCredential' },
  })
})

test('uses the first account with a saved credential as the default for status and access', async () => {
  const outcome = await run(
    Effect.gen(function* () {
      const vault = yield* memoryVault()

      yield* vault.set(
        'chatgpt-accounts',
        Redacted.make(
          JSON.stringify([
            { account: accountId, entry: `chatgpt:${accountId}` },
            { account: otherAccountId, entry: `chatgpt:${otherAccountId}` },
          ]),
        ),
      )

      return yield* Effect.gen(function* () {
        yield* (yield* CredentialStore).set(otherCredential)

        const auth = yield* ChatGptAuth
        const status = yield* auth.status
        const access = yield* auth.credential

        return { status: status._tag === 'SignedIn' && status.accountId, access: access.accountId }
      }).pipe(Effect.provide(authLayer(unexpected, CredentialStore.layerVault(vault))))
    }),
  )

  expect(outcome).toEqual({ status: otherAccountId, access: otherAccountId })
})

test('saves a rotated credential when the last caller leaves and the request deadline passes', async () => {
  const saved = await run(
    Effect.gen(function* () {
      const writing = yield* Deferred.make<void>()
      const finish = yield* Deferred.make<void>()

      const delayedStore = Layer.effect(
        CredentialStore,
        Effect.gen(function* () {
          const store = yield* CredentialStore

          return CredentialStore.of({
            ...store,
            set: (credential) =>
              Deferred.succeed(writing, undefined).pipe(
                Effect.andThen(Deferred.await(finish)),
                Effect.andThen(store.set(credential)),
              ),
          })
        }),
      ).pipe(Layer.provide(CredentialStore.layerMemory(entry)))

      return yield* Effect.gen(function* () {
        const auth = yield* ChatGptAuth
        const store = yield* CredentialStore

        yield* TestClock.setTime(120_000)

        const request = yield* auth.credential.pipe(Effect.forkChild({ startImmediately: true }))

        yield* Deferred.await(writing)

        const interrupted = yield* Fiber.interrupt(request).pipe(
          Effect.forkChild({ startImmediately: true }),
        )

        yield* TestClock.adjust('21 seconds')

        yield* Deferred.succeed(finish, undefined)

        yield* Fiber.join(interrupted)

        return yield* store.get(accountId)
      }).pipe(Effect.provide(authLayer(() => Effect.sync(tokenResponse), delayedStore)))
    }),
  )

  expect(Option.map(saved, (credential) => Redacted.value(credential.refreshToken))).toEqual(
    Option.some(nextRefresh),
  )
})

test('returns the rotation on write failure and retries saving it before reusing the store', async () => {
  const outcome = await run(
    Effect.gen(function* () {
      const attempted: Array<string | undefined> = []
      let writable = false

      const recoveredStore = Layer.effect(
        CredentialStore,
        Effect.gen(function* () {
          const store = yield* CredentialStore

          return CredentialStore.of({
            ...store,
            set: (credential) =>
              Effect.suspend(() =>
                writable
                  ? store.set(credential)
                  : Effect.fail(new StoreUnavailable({ reason: 'Write' })),
              ),
          })
        }),
      ).pipe(Layer.provide(CredentialStore.layerMemory(entry)))

      const layer = authLayer(
        (request) =>
          Effect.sync(() => {
            attempted.push(form(request).refresh_token)

            return tokenResponse()
          }),
        recoveredStore,
      )

      return yield* Effect.gen(function* () {
        const auth = yield* ChatGptAuth
        const store = yield* CredentialStore

        yield* TestClock.setTime(120_000)

        const first = yield* auth.credential
        const fromMemory = yield* auth.credential
        const beforeRecovery = yield* store.get(accountId)

        writable = true

        const readOnly = yield* auth.accountCredential(accountId, 'ReadOnly')
        const afterRead = yield* store.get(accountId)

        return {
          first,
          fromMemory,
          beforeRecovery,
          readOnly,
          afterRead,
          recovered: yield* auth.credential,
          saved: yield* store.get(accountId),
          attempted,
        }
      }).pipe(Effect.provide(layer))
    }),
  )

  const expected = { accountId, accessToken: Redacted.make(accessToken) }

  expect(outcome.first).toEqual(expected)
  expect(outcome.fromMemory).toEqual(expected)
  expect(outcome.readOnly).toEqual(expected)
  expect(outcome.afterRead).toEqual(outcome.beforeRecovery)
  expect(outcome.recovered).toEqual(expected)
  expect(outcome.attempted).toEqual([oldRefresh])

  expect(
    Option.map(outcome.beforeRecovery, (credential) => Redacted.value(credential.refreshToken)),
  ).toEqual(Option.some(oldRefresh))

  expect(
    Option.map(outcome.saved, (credential) => Redacted.value(credential.refreshToken)),
  ).toEqual(Option.some(nextRefresh))
})

test('keeps the rotated token when the store cannot be read right after the refresh', async () => {
  const outcome = await run(
    Effect.gen(function* () {
      const saved = yield* CredentialStore
      const attempted: Array<string | undefined> = []
      let readable = true

      const store = Layer.succeed(CredentialStore, {
        ...saved,
        get: (account) =>
          Effect.suspend(() =>
            readable ? saved.get(account) : Effect.fail(new StoreUnavailable({ reason: 'Read' })),
          ),
      })

      const layer = authLayer(
        (request) =>
          Effect.sync(() => {
            const token = form(request).refresh_token
            const reused = attempted.includes(token)

            attempted.push(token)

            readable = false

            return reused
              ? Response.json({ error: { code: 'refresh_token_reused' } }, { status: 401 })
              : tokenResponse()
          }),
        store,
      )

      return yield* Effect.gen(function* () {
        const auth = yield* ChatGptAuth

        yield* TestClock.setTime(120_000)

        const failure = yield* Effect.flip(auth.credential)

        readable = true

        return {
          failure,
          recovered: yield* Effect.result(auth.credential),
          saved: yield* saved.get(accountId),
          attempted,
        }
      }).pipe(Effect.provide(layer))
    }).pipe(Effect.provide(CredentialStore.layerMemory(entry))),
  )

  expect(outcome.failure).toMatchObject({ _tag: 'StoreUnavailable', reason: 'Read' })

  expect(outcome.recovered).toEqual(
    Result.succeed({ accountId, accessToken: Redacted.make(accessToken) }),
  )

  expect(outcome.attempted).toEqual([oldRefresh])

  expect(
    Option.map(outcome.saved, (credential) => Redacted.value(credential.refreshToken)),
  ).toEqual(Option.some(nextRefresh))
})

test('saves the second of two unsaved rotations after the store recovers', async () => {
  const outcome = await run(
    Effect.gen(function* () {
      const saved = yield* CredentialStore
      const attempted: Array<string | undefined> = []
      let available = false
      let readable = true

      const store = Layer.succeed(CredentialStore, {
        ...saved,
        get: (account) =>
          Effect.suspend(() =>
            readable ? saved.get(account) : Effect.fail(new StoreUnavailable({ reason: 'Read' })),
          ),
        set: (credential) =>
          Effect.suspend(() =>
            available
              ? saved.set(credential)
              : Effect.fail(new StoreUnavailable({ reason: 'Write' })),
          ),
      })

      const layer = authLayer(
        (request) =>
          Effect.sync(() => {
            attempted.push(form(request).refresh_token)

            readable = attempted.length < 2

            return Response.json({
              access_token: `${oldAccess}-${attempted.length}`,
              refresh_token: `rotation-${attempted.length}`,
              expires_in: 600,
            })
          }),
        store,
      )

      return yield* Effect.gen(function* () {
        const auth = yield* ChatGptAuth
        const first = yield* auth.refreshRejectedAccess(yield* auth.credential)
        const failure = yield* Effect.flip(auth.refreshRejectedAccess(first))

        readable = true

        available = true

        return {
          failure,
          recovered: yield* auth.credential,
          saved: yield* saved.get(accountId),
          attempted,
        }
      }).pipe(Effect.provide(layer))
    }).pipe(Effect.provide(CredentialStore.layerMemory(entry))),
  )

  expect(outcome.failure).toMatchObject({ _tag: 'StoreUnavailable', reason: 'Read' })
  expect(Redacted.value(outcome.recovered.accessToken)).toBe(`${oldAccess}-2`)
  expect(outcome.attempted).toEqual([oldRefresh, 'rotation-1'])

  expect(
    Option.map(outcome.saved, (credential) => Redacted.value(credential.refreshToken)),
  ).toEqual(Option.some('rotation-2'))
})

test('drops an unsaved rotation when 401 recovery finds a newer same-account credential', async () => {
  const rotatedAccess = `${oldAccess}-rotated`

  const replacement = ChatGptCredential.make({
    accountId,
    accessToken: Redacted.make('newer-access'),
    refreshToken: Redacted.make(oldRefresh),
    expiresAt: DateTime.makeUnsafe(600_000),
  })

  const observed = await run(
    Effect.gen(function* () {
      const saved = yield* CredentialStore
      let rejectWrite = true

      const store = Layer.succeed(CredentialStore, {
        ...saved,
        set: (credential) =>
          Effect.suspend(() =>
            rejectWrite
              ? Effect.fail(new StoreUnavailable({ reason: 'Write' }))
              : saved.set(credential),
          ),
      })

      return yield* Effect.gen(function* () {
        const auth = yield* ChatGptAuth
        const rejected = yield* auth.credential

        const rotation = yield* auth.refreshRejectedAccess(rejected)

        yield* saved.set(replacement)

        rejectWrite = false

        return {
          rotation,
          recovered: yield* auth.refreshRejectedAccess(rejected),
          saved: yield* saved.get(accountId),
        }
      }).pipe(
        Effect.provide(
          authLayer(
            () =>
              Effect.sync(() =>
                Response.json({
                  access_token: rotatedAccess,
                  refresh_token: nextRefresh,
                  expires_in: 600,
                }),
              ),
            store,
          ),
        ),
      )
    }).pipe(Effect.provide(CredentialStore.layerMemory(entry))),
  )

  expect(Redacted.value(observed.rotation.accessToken)).toBe(rotatedAccess)
  expect(observed.recovered.accountId).toBe(accountId)
  expect(Redacted.value(observed.recovered.accessToken)).toBe('newer-access')

  expect(Option.map(observed.saved, (value) => Redacted.value(value.refreshToken))).toEqual(
    Option.some(oldRefresh),
  )

  expect(Option.map(observed.saved, (value) => Redacted.value(value.accessToken))).toEqual(
    Option.some('newer-access'),
  )
})

test('times out an unanswered refresh without deleting the stored credential', async () => {
  const outcome = await run(
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>()

      const layer = authLayer(
        () => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
        CredentialStore.layerMemory(entry),
      )

      return yield* Effect.gen(function* () {
        const auth = yield* ChatGptAuth
        const store = yield* CredentialStore

        yield* TestClock.setTime(120_000)

        const result = yield* Effect.flip(auth.credential).pipe(
          Effect.forkChild({ startImmediately: true }),
        )

        yield* Deferred.await(entered)

        yield* TestClock.adjust('20 seconds')

        return { error: yield* Fiber.join(result), saved: yield* store.get(accountId) }
      }).pipe(Effect.provide(layer))
    }),
  )

  expect(outcome.error).toMatchObject({ _tag: 'RefreshFailed', reason: 'RequestTimeout' })

  expect(Option.getOrUndefined(outcome.saved)).toMatchObject({
    refreshToken: Redacted.make(oldRefresh),
  })
})

test('reports unreadable credentials without deleting them', async () => {
  const corrupt = await run(
    Effect.gen(function* () {
      const auth = yield* ChatGptAuth

      return {
        status: yield* Effect.flip(auth.status),
        access: yield* Effect.flip(auth.credential),
      }
    }).pipe(
      Effect.provide(
        authLayer(unexpected, CredentialStore.layerMemory(Redacted.make('{"unreadable":'))),
      ),
    ),
  )

  const invalid = { _tag: 'StoreUnavailable', reason: 'InvalidCredential' }

  expect(corrupt.status).toMatchObject(invalid)
  expect(corrupt.access).toMatchObject(invalid)
})

test('does not begin either authorization flow when the credential store is unavailable', async () => {
  const unavailable = new StoreUnavailable({ reason: 'Read' })

  const layer = authLayer(
    unexpected,
    Layer.succeed(CredentialStore, {
      accounts: Effect.fail(unavailable),
      list: Effect.fail(unavailable),
      get: unexpected,
      set: unexpected,
      delete: unexpected,
      clear: unexpected(),
      setDefault: unexpected,
    }),
  )

  const errors = await run(
    Effect.gen(function* () {
      const auth = yield* ChatGptAuth

      return yield* Effect.all([
        Effect.flip(auth.signIn({ method: 'Browser', onPrompt: unexpected })),
        Effect.flip(auth.signIn({ method: 'Device', onPrompt: unexpected })),
      ])
    }).pipe(Effect.provide(layer)),
  )

  expect(errors).toEqual([unavailable, unavailable])
})
