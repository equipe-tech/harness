import { expect, test } from 'bun:test'

import { DateTime, Effect, Option, Redacted } from 'effect'

import {
  ChatGptAccountId,
  ChatGptCredential,
  CredentialStore,
  memoryVault,
  StoreUnavailable,
} from './credential-store.ts'

const credential = (account: string, access: string) =>
  ChatGptCredential.make({
    accessToken: Redacted.make(access),
    refreshToken: Redacted.make(`${access}-refresh`),
    expiresAt: DateTime.makeUnsafe(1_800_000_000_000),
    accountId: ChatGptAccountId.make(account),
  })

const first = credential('store-account', 'store-access-fixture')
const second = credential('second-account', 'second-access-fixture')

const roundTrip = () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* CredentialStore

      yield* store.set(first)

      const saved = yield* store.get(first.accountId)

      yield* store.delete(first.accountId)

      yield* store.delete(first.accountId)

      return { saved, deleted: yield* store.get(first.accountId), accounts: yield* store.accounts }
    }).pipe(Effect.provide(CredentialStore.layerMemory())),
  )

const readEntry = (raw: string) =>
  Effect.runPromise(
    Effect.gen(function* () {
      return yield* Effect.flip((yield* CredentialStore).accounts)
    }).pipe(Effect.provide(CredentialStore.layerMemory(Redacted.make(raw)))),
  )

test('stores and deletes a credential through the JSON boundary', async () => {
  const { saved, deleted, accounts } = await roundTrip()

  expect(Option.map(saved, (value) => Redacted.value(value.accessToken))).toEqual(
    Option.some('store-access-fixture'),
  )

  expect(Option.map(saved, (value) => Redacted.value(value.refreshToken))).toEqual(
    Option.some('store-access-fixture-refresh'),
  )

  expect(saved).toEqual(Option.some(first))
  expect(deleted).toEqual(Option.none())
  expect(accounts).toEqual([])
})

test('keeps an earlier single credential in place as the first account', async () => {
  const legacy = Redacted.make(
    `{"_tag":"ChatGptCredential","accessToken":"store-access-fixture","refreshToken":"store-access-fixture-refresh","accountId":"store-account","expiresAt":1800000000000}`,
  )

  const observed = await Effect.runPromise(
    Effect.gen(function* () {
      const vault = yield* memoryVault(legacy)
      const store = yield* Effect.provide(CredentialStore, CredentialStore.layerVault(vault))

      yield* store.set(second)

      const added = yield* store.accounts
      const legacyEntry = yield* vault.get('chatgpt')

      yield* store.setDefault(second.accountId)

      const reordered = yield* store.accounts

      yield* store.delete(first.accountId)

      return {
        added,
        legacyKept: legacyEntry !== null,
        reordered,
        remaining: yield* store.accounts,
        legacyAfterDelete: yield* vault.get('chatgpt'),
        secondEntry: yield* vault.get('chatgpt:second-account'),
        first: yield* store.get(first.accountId),
      }
    }),
  )

  expect(observed.added).toEqual([first.accountId, second.accountId])
  expect(observed.legacyKept).toBe(true)
  expect(observed.reordered).toEqual([second.accountId, first.accountId])
  expect(observed.remaining).toEqual([second.accountId])
  expect(observed.legacyAfterDelete).toBeNull()
  expect(observed.secondEntry).not.toBeNull()
  expect(observed.first).toEqual(Option.none())
})

test('rejects a foreign credential in the saved entry', async () => {
  const foreign = await readEntry(
    '{"_tag":"OtherCredential","accessToken":"foreign-access","refreshToken":"foreign-refresh","accountId":"foreign-account","expiresAt":1800000000000}',
  )

  expect(foreign).toMatchObject({ _tag: 'StoreUnavailable', reason: 'InvalidCredential' })
})

const raw = (account: string) =>
  Redacted.make(
    `{"_tag":"ChatGptCredential","accessToken":"${account}-access","refreshToken":"${account}-refresh","accountId":"${account}","email":"${account}@example.com","expiresAt":1800000000000}`,
  )

test('lists the reconciled legacy credential even when another process replaces it', async () => {
  const observed = await Effect.runPromise(
    Effect.gen(function* () {
      const vault = yield* memoryVault(raw('store-account'))
      const store = yield* Effect.provide(CredentialStore, CredentialStore.layerVault(vault))

      yield* store.set(second)

      const replacing = CredentialStore.layerVault({
        ...vault,
        get: (name) =>
          name === 'chatgpt'
            ? Effect.tap(vault.get(name), () => vault.set(name, raw('replacement')))
            : vault.get(name),
      })

      const reader = yield* Effect.provide(CredentialStore, replacing)

      return { during: yield* reader.list, after: yield* reader.list }
    }).pipe(Effect.timeout('30 seconds')),
  )

  expect(observed.during).toMatchObject([
    { accountId: 'store-account', email: 'store-account@example.com' },
    { accountId: 'second-account' },
  ])

  expect(observed.after).toMatchObject([
    { accountId: 'replacement', email: 'replacement@example.com' },
    { accountId: 'second-account' },
  ])
})

test('rejects a valid credential for a different indexed account during listing', async () => {
  const failure = await Effect.runPromise(
    Effect.gen(function* () {
      const vault = yield* memoryVault()
      const store = yield* Effect.provide(CredentialStore, CredentialStore.layerVault(vault))

      yield* store.set(first)

      yield* vault.set('chatgpt:store-account', raw('second-account'))

      return yield* Effect.flip(store.list)
    }).pipe(Effect.timeout('30 seconds')),
  )

  expect(failure).toMatchObject({ _tag: 'StoreUnavailable', reason: 'InvalidCredential' })
})

test('rejects a foreign credential in an indexed account entry', async () => {
  const observed = await Effect.runPromise(
    Effect.gen(function* () {
      const vault = yield* memoryVault()

      yield* vault.set(
        'chatgpt-accounts',
        Redacted.make('[{"account":"store-account","entry":"chatgpt:store-account"}]'),
      )

      yield* vault.set(
        'chatgpt:store-account',
        Redacted.make('{"_tag":"OtherCredential","accountId":"store-account"}'),
      )

      const store = yield* Effect.provide(CredentialStore, CredentialStore.layerVault(vault))

      return yield* Effect.flip(store.get(first.accountId))
    }),
  )

  expect(observed).toMatchObject({ _tag: 'StoreUnavailable', reason: 'InvalidCredential' })
})

test('removes a new credential when its account list cannot be written', async () => {
  const observed = await Effect.runPromise(
    Effect.gen(function* () {
      const vault = yield* memoryVault()

      const failingList = {
        ...vault,
        set: (name: string, value: Redacted.Redacted<string>) =>
          name === 'chatgpt-accounts'
            ? Effect.fail(new StoreUnavailable({ reason: 'Write' }))
            : vault.set(name, value),
      }

      const store = yield* Effect.provide(CredentialStore, CredentialStore.layerVault(failingList))

      return {
        failure: yield* Effect.flip(store.set(first)),
        entry: yield* vault.get('chatgpt:store-account'),
      }
    }),
  )

  expect(observed).toEqual({ failure: new StoreUnavailable({ reason: 'Write' }), entry: null })
})

test('follows the account that an earlier version saved in the legacy entry', async () => {
  const observed = await Effect.runPromise(
    Effect.gen(function* () {
      const vault = yield* memoryVault(raw('store-account'))
      const store = yield* Effect.provide(CredentialStore, CredentialStore.layerVault(vault))

      yield* store.set(second)

      yield* vault.set('chatgpt', raw('replacement-account'))

      const listed = yield* store.accounts

      yield* store.delete(first.accountId)

      return {
        listed,
        legacy: yield* vault.get('chatgpt'),
        replaced: yield* store.get(first.accountId),
        afterDelete: yield* store.accounts,
      }
    }),
  )

  expect(observed.listed).toEqual([ChatGptAccountId.make('replacement-account'), second.accountId])
  expect(observed.legacy).not.toBeNull()
  expect(observed.replaced).toEqual(Option.none())

  expect(observed.afterDelete).toEqual([
    ChatGptAccountId.make('replacement-account'),
    second.accountId,
  ])
})

test('refuses to sign out of every account when the account list is unreadable', async () => {
  const observed = await Effect.runPromise(
    Effect.gen(function* () {
      const vault = yield* memoryVault()

      yield* vault.set('chatgpt:store-account', raw('store-account'))

      yield* vault.set('chatgpt-accounts', Redacted.make('not json'))

      const store = yield* Effect.provide(CredentialStore, CredentialStore.layerVault(vault))

      return {
        failure: yield* Effect.flip(store.clear),
        entry: yield* vault.get('chatgpt:store-account'),
      }
    }),
  )

  expect(observed.failure).toMatchObject({ _tag: 'StoreUnavailable', reason: 'InvalidCredential' })
  expect(observed.entry).not.toBeNull()
})
