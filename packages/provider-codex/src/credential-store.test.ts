import { expect, test } from 'bun:test'

import { DateTime, Effect, Option, Redacted } from 'effect'

import { ChatGptAccountId, ChatGptCredential, CredentialStore } from './credential-store.ts'

const credential = ChatGptCredential.make({
  accessToken: Redacted.make('store-access-fixture'),
  refreshToken: Redacted.make('store-refresh-fixture'),
  expiresAt: DateTime.makeUnsafe(1_800_000_000_000),
  accountId: ChatGptAccountId.make('store-account'),
})

const roundTrip = () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* CredentialStore

      yield* store.set(credential)

      const saved = yield* store.get

      yield* store.delete

      yield* store.delete

      return { saved, deleted: yield* store.get }
    }).pipe(Effect.provide(CredentialStore.layerMemory())),
  )

const readEntry = (raw: string) =>
  Effect.runPromise(
    Effect.gen(function* () {
      return yield* Effect.flip((yield* CredentialStore).get)
    }).pipe(Effect.provide(CredentialStore.layerMemory(Redacted.make(raw)))),
  )

test('stores and deletes a credential through the JSON boundary', async () => {
  const { saved, deleted } = await roundTrip()

  expect(Option.map(saved, (value) => Redacted.value(value.accessToken))).toEqual(
    Option.some('store-access-fixture'),
  )

  expect(Option.map(saved, (value) => Redacted.value(value.refreshToken))).toEqual(
    Option.some('store-refresh-fixture'),
  )

  expect(saved).toEqual(Option.some(credential))
  expect(deleted).toEqual(Option.none())
})

test('rejects a foreign credential in the saved entry', async () => {
  const foreign = await readEntry(
    '{"_tag":"OtherCredential","accessToken":"foreign-access","refreshToken":"foreign-refresh","accountId":"foreign-account","expiresAt":1800000000000}',
  )

  expect(foreign).toMatchObject({ _tag: 'StoreUnavailable', reason: 'InvalidCredential' })
})
