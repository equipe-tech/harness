import { expect, test } from 'bun:test'

import { DateTime, Effect, Option, Redacted } from 'effect'

import { ChatGptAccountId, ChatGptCredential, CredentialStore } from './credential-store.ts'

const credential = ChatGptCredential.make({
  accessToken: Redacted.make('store-access-fixture'),
  refreshToken: Redacted.make('store-refresh-fixture'),
  expiresAt: DateTime.makeUnsafe(1_800_000_000_000),
  accountId: ChatGptAccountId.make('store-account'),
})

const roundTrip = await Effect.runPromise(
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
      return yield* (yield* CredentialStore).get
    }).pipe(Effect.provide(CredentialStore.layerMemory(Redacted.make(raw)))),
  )

const corrupt = await readEntry('not JSON')

const foreign = await readEntry(
  '{"_tag":"OtherCredential","accessToken":"foreign-access","refreshToken":"foreign-refresh","accountId":"foreign-account","expiresAt":1800000000000}',
)

test('stores and deletes a credential through the JSON boundary', () => {
  expect(roundTrip.saved).toEqual(Option.some(credential))
  expect(roundTrip.deleted).toEqual(Option.none())
})

test('reads corrupt JSON as no credential', () => {
  expect(corrupt).toEqual(Option.none())
})

test('reads a foreign credential as no credential', () => {
  expect(foreign).toEqual(Option.none())
})
