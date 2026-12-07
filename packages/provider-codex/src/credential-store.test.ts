import { expect, test } from 'bun:test'

import { DateTime, Effect, Option, Redacted } from 'effect'

import {
  ChatGptAccountId,
  ChatGptCredential,
  CredentialStore,
  memoryVault,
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
