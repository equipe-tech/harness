import { Context, Data, Effect, Layer, Option, Redacted, Ref, Schema } from 'effect'

export const ChatGptAccountId = Schema.NonEmptyString.pipe(Schema.brand('ChatGptAccountId'))

export const ChatGptCredential = Schema.TaggedStruct('ChatGptCredential', {
  accessToken: Schema.RedactedFromValue(Schema.NonEmptyString),
  refreshToken: Schema.RedactedFromValue(Schema.NonEmptyString),
  expiresAt: Schema.DateTimeUtcFromMillis,
  accountId: ChatGptAccountId,
})

export type ChatGptCredential = typeof ChatGptCredential.Type

export class StoreUnavailable extends Data.TaggedError('StoreUnavailable')<{
  readonly reason: 'Read' | 'Write' | 'Delete' | 'LockTimeout' | 'LockFailed' | 'InvalidCredential'
}> {}

interface CredentialStoreService {
  readonly get: Effect.Effect<Option.Option<ChatGptCredential>, StoreUnavailable>
  readonly set: (credential: ChatGptCredential) => Effect.Effect<void, StoreUnavailable>
  readonly delete: Effect.Effect<void, StoreUnavailable>
}

export interface SecretEntry {
  readonly get: Effect.Effect<Redacted.Redacted<string> | null, StoreUnavailable>
  readonly set: (value: Redacted.Redacted<string>) => Effect.Effect<void, StoreUnavailable>
  readonly delete: Effect.Effect<void, StoreUnavailable>
}

const entry = { service: 'harness', name: 'chatgpt' }
const encoded = Schema.fromJsonString(ChatGptCredential)
const decode = Schema.decodeUnknownOption(encoded)
const encode = Schema.encodeEffect(encoded)

const credentialStore = (secret: SecretEntry): CredentialStoreService => ({
  get: secret.get.pipe(
    Effect.flatMap((value) => {
      if (value === null) {
        return Effect.succeed(Option.none())
      }

      return Option.match(decode(Redacted.value(value)), {
        onNone: () => Effect.fail(new StoreUnavailable({ reason: 'InvalidCredential' })),
        onSome: (credential) => Effect.succeed(Option.some(credential)),
      })
    }),
  ),
  set: (credential) =>
    encode(credential).pipe(
      Effect.mapError(() => new StoreUnavailable({ reason: 'Write' })),
      Effect.flatMap((value) => secret.set(Redacted.make(value))),
    ),
  delete: secret.delete,
})

const secrets = <A>(reason: StoreUnavailable['reason'], run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: () => new StoreUnavailable({ reason }) }).pipe(
    Effect.uninterruptible,
  )

export class CredentialStore extends Context.Service<CredentialStore, CredentialStoreService>()(
  '@harness/provider-codex/CredentialStore',
) {
  static layerSecret(secret: SecretEntry) {
    return Layer.succeed(CredentialStore, credentialStore(secret))
  }

  static readonly layerBun = CredentialStore.layerSecret({
    get: secrets('Read', () => Bun.secrets.get(entry)).pipe(
      Effect.map((value) => (value === null ? null : Redacted.make(value))),
    ),
    set: (value) =>
      secrets('Write', () => Bun.secrets.set({ ...entry, value: Redacted.value(value) })),
    delete: secrets('Delete', () => Bun.secrets.delete(entry)).pipe(Effect.asVoid),
  })

  static layerMemory(initial: Redacted.Redacted<string> | null = null) {
    return Layer.effect(
      CredentialStore,
      Ref.make(initial).pipe(
        Effect.map((ref) =>
          credentialStore({
            get: Ref.get(ref),
            set: (value) => Ref.set(ref, value),
            delete: Ref.set(ref, null),
          }),
        ),
      ),
    )
  }
}
