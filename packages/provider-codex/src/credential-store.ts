import { Context, Data, Effect, Layer, Option, Redacted, Ref, Schema } from 'effect'

export const ChatGptAccountId = Schema.NonEmptyString.pipe(Schema.brand('ChatGptAccountId'))

export type ChatGptAccountId = typeof ChatGptAccountId.Type

export const ChatGptCredential = Schema.TaggedStruct('ChatGptCredential', {
  accessToken: Schema.RedactedFromValue(Schema.NonEmptyString),
  refreshToken: Schema.RedactedFromValue(Schema.NonEmptyString),
  expiresAt: Schema.DateTimeUtcFromMillis,
  accountId: ChatGptAccountId,
  email: Schema.optionalKey(Schema.NonEmptyString),
})

export type ChatGptCredential = typeof ChatGptCredential.Type

export class StoreUnavailable extends Data.TaggedError('StoreUnavailable')<{
  readonly reason: 'Read' | 'Write' | 'Delete' | 'LockTimeout' | 'LockFailed' | 'InvalidCredential'
}> {}

interface CredentialStoreService {
  readonly accounts: Effect.Effect<ReadonlyArray<ChatGptAccountId>, StoreUnavailable>
  readonly list: Effect.Effect<ReadonlyArray<ChatGptCredential>, StoreUnavailable>
  readonly get: (
    accountId: ChatGptAccountId,
  ) => Effect.Effect<Option.Option<ChatGptCredential>, StoreUnavailable>
  readonly set: (credential: ChatGptCredential) => Effect.Effect<void, StoreUnavailable>
  readonly delete: (accountId: ChatGptAccountId) => Effect.Effect<boolean, StoreUnavailable>
  readonly clear: Effect.Effect<void, StoreUnavailable>
  readonly setDefault: (accountId: ChatGptAccountId) => Effect.Effect<boolean, StoreUnavailable>
}

interface SecretVault {
  readonly get: (name: string) => Effect.Effect<Redacted.Redacted<string> | null, StoreUnavailable>
  readonly set: (
    name: string,
    value: Redacted.Redacted<string>,
  ) => Effect.Effect<void, StoreUnavailable>
  readonly delete: (name: string) => Effect.Effect<void, StoreUnavailable>
}

export const legacyEntry = 'chatgpt'
const listEntry = 'chatgpt-accounts'
const accountEntry = (accountId: ChatGptAccountId) => `chatgpt:${accountId}`

const AccountEntry = Schema.Struct({ account: ChatGptAccountId, entry: Schema.NonEmptyString })

type AccountEntry = typeof AccountEntry.Type

const encodedCredential = Schema.fromJsonString(ChatGptCredential)
const decodeCredential = Schema.decodeUnknownOption(encodedCredential)
const encodeCredential = Schema.encodeEffect(encodedCredential)

const encodedList = Schema.fromJsonString(Schema.Array(AccountEntry))
const decodeList = Schema.decodeUnknownOption(encodedList)
const encodeList = Schema.encodeEffect(encodedList)

const invalid = () => new StoreUnavailable({ reason: 'InvalidCredential' })

const readCredential = (value: Redacted.Redacted<string>) =>
  Option.match(decodeCredential(Redacted.value(value)), {
    onNone: () => Effect.fail(invalid()),
    onSome: Effect.succeed,
  })

const reconcileLegacy = (
  list: ReadonlyArray<AccountEntry>,
  legacyAccount: ChatGptAccountId | undefined,
): ReadonlyArray<AccountEntry> => {
  const others = list.filter(({ entry }) => entry !== legacyEntry)

  if (legacyAccount === undefined || others.some(({ account }) => account === legacyAccount)) {
    return others
  }

  const legacy = { account: legacyAccount, entry: legacyEntry }

  return list.some(({ entry }) => entry === legacyEntry)
    ? list.map((item) => (item.entry === legacyEntry ? legacy : item))
    : [...others, legacy]
}

const credentialStore = (vault: SecretVault): CredentialStoreService => {
  const snapshot = Effect.gen(function* () {
    const [list, legacy] = yield* Effect.all([vault.get(listEntry), vault.get(legacyEntry)], {
      concurrency: 'unbounded',
    })

    const credential = legacy === null ? Option.none() : decodeCredential(Redacted.value(legacy))

    if (list === null && legacy !== null && Option.isNone(credential)) {
      return yield* Effect.fail(invalid())
    }

    const indexed =
      list === null
        ? []
        : yield* Option.match(decodeList(Redacted.value(list)), {
            onNone: () => Effect.fail(invalid()),
            onSome: Effect.succeed,
          })

    return {
      list: reconcileLegacy(indexed, Option.getOrUndefined(credential)?.accountId),
      legacy: credential,
    }
  })

  const entries = Effect.map(snapshot, ({ list }) => list)

  const writeList = (next: ReadonlyArray<AccountEntry>) =>
    next.length === 0
      ? vault.delete(listEntry)
      : encodeList(next).pipe(
          Effect.mapError(() => new StoreUnavailable({ reason: 'Write' })),
          Effect.flatMap((value) => vault.set(listEntry, Redacted.make(value))),
        )

  const find = (accountId: ChatGptAccountId) =>
    Effect.map(entries, (list) => list.find(({ account }) => account === accountId))

  const replaceable = entries.pipe(
    Effect.catchIf(
      ({ reason }) => reason === 'InvalidCredential',
      () => Effect.succeed<ReadonlyArray<AccountEntry>>([]),
    ),
  )

  const loadEntry = (found: AccountEntry) =>
    Effect.gen(function* () {
      const value = yield* vault.get(found.entry)

      if (value === null) {
        return Option.none<ChatGptCredential>()
      }

      const credential = yield* readCredential(value)

      return credential.accountId === found.account
        ? Option.some(credential)
        : yield* Effect.fail(invalid())
    })

  return {
    accounts: Effect.map(entries, (list) => list.map(({ account }) => account)),
    list: Effect.flatMap(snapshot, ({ list, legacy }) =>
      Effect.forEach(
        list,
        (found) => (found.entry === legacyEntry ? Effect.succeed(legacy) : loadEntry(found)),
        { concurrency: 'unbounded' },
      ).pipe(Effect.map((saved) => saved.flatMap((entry) => Option.toArray(entry)))),
    ),
    get: (accountId) =>
      Effect.flatMap(find(accountId), (found) =>
        found === undefined ? Effect.succeedNone : loadEntry(found),
      ),
    set: (credential) =>
      Effect.gen(function* () {
        const list = yield* replaceable
        const found = list.find(({ account }) => account === credential.accountId)
        const entry = found?.entry ?? accountEntry(credential.accountId)

        const value = yield* encodeCredential(credential).pipe(
          Effect.mapError(() => new StoreUnavailable({ reason: 'Write' })),
        )

        yield* vault.set(entry, Redacted.make(value))

        if (!found) {
          yield* writeList([...list, { account: credential.accountId, entry }]).pipe(
            Effect.tapError(() => Effect.ignore(vault.delete(entry))),
          )
        }
      }),
    delete: (accountId) =>
      Effect.gen(function* () {
        const list = yield* entries
        const found = list.find(({ account }) => account === accountId)

        if (!found) {
          return false
        }

        yield* vault.delete(found.entry)

        if ((yield* vault.get(listEntry)) !== null) {
          yield* writeList(list.filter((entry) => entry !== found))
        }

        return true
      }),
    clear: Effect.gen(function* () {
      for (const { entry } of yield* entries) {
        yield* vault.delete(entry)
      }

      yield* vault.delete(listEntry)

      yield* vault.delete(legacyEntry)
    }),
    setDefault: (accountId) =>
      Effect.gen(function* () {
        const list = yield* entries
        const found = list.find(({ account }) => account === accountId)

        if (!found) {
          return false
        }

        if (list[0] !== found) {
          yield* writeList([found, ...list.filter((entry) => entry !== found)])
        }

        return true
      }),
  }
}

const secrets = <A>(reason: StoreUnavailable['reason'], run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: () => new StoreUnavailable({ reason }) }).pipe(
    Effect.uninterruptible,
  )

const service = 'harness'

export const memoryVault = (initial: Redacted.Redacted<string> | null = null) =>
  Effect.map(
    Ref.make(
      new Map<string, Redacted.Redacted<string>>(initial === null ? [] : [[legacyEntry, initial]]),
    ),
    (ref): SecretVault => ({
      get: (name) => Effect.map(Ref.get(ref), (entries) => entries.get(name) ?? null),
      set: (name, value) => Ref.update(ref, (entries) => new Map(entries).set(name, value)),
      delete: (name) =>
        Ref.update(ref, (entries) => {
          const next = new Map(entries)

          next.delete(name)

          return next
        }),
    }),
  )

export class CredentialStore extends Context.Service<CredentialStore, CredentialStoreService>()(
  '@harness/provider-codex/CredentialStore',
) {
  static layerVault(vault: SecretVault) {
    return Layer.succeed(CredentialStore, credentialStore(vault))
  }

  static readonly layerBun = CredentialStore.layerVault({
    get: (name) =>
      secrets('Read', () => Bun.secrets.get({ service, name })).pipe(
        Effect.map((value) => (value === null ? null : Redacted.make(value))),
      ),
    set: (name, value) =>
      secrets('Write', () => Bun.secrets.set({ service, name, value: Redacted.value(value) })),
    delete: (name) =>
      secrets('Delete', () => Bun.secrets.delete({ service, name })).pipe(Effect.asVoid),
  })

  static layerMemory(initial: Redacted.Redacted<string> | null = null) {
    return Layer.effect(CredentialStore, Effect.map(memoryVault(initial), credentialStore))
  }
}
