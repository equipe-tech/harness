import { Cache, Context, DateTime, Duration, Effect, Equal, Layer, Option, Semaphore } from 'effect'
import type { Redacted } from 'effect'
import { FetchHttpClient, HttpClient } from 'effect/http'

import { RefreshFailed, SignedOut, SignInFailed } from './chatgpt-auth-error.ts'
import { chatGptCallback } from './chatgpt-callback.ts'
import { browserAuthorization, codexOAuth, deviceVerificationUrl } from './chatgpt-oauth.ts'
import { CredentialStore } from './credential-store.ts'
import type { ChatGptCredential, StoreUnavailable } from './credential-store.ts'

export { RefreshFailed, SignedOut, SignInFailed } from './chatgpt-auth-error.ts'

export type ChatGptAccess = Pick<ChatGptCredential, 'accessToken' | 'accountId'>

type SignedIn = Pick<ChatGptCredential, 'accountId' | 'expiresAt'> & { readonly _tag: 'SignedIn' }

export type ChatGptSignInState = { readonly _tag: 'SignedOut' } | SignedIn

export type ChatGptSignInPrompt =
  | { readonly _tag: 'Browser'; readonly url: string }
  | { readonly _tag: 'Device'; readonly url: string; readonly userCode: Redacted.Redacted<string> }

export interface ChatGptSignIn {
  readonly method: ChatGptSignInPrompt['_tag']
  readonly onPrompt: (prompt: ChatGptSignInPrompt) => Effect.Effect<void>
}

interface ChatGptAuthService {
  readonly signIn: (
    options: ChatGptSignIn,
  ) => Effect.Effect<SignedIn, SignInFailed | StoreUnavailable>
  readonly status: Effect.Effect<ChatGptSignInState, StoreUnavailable>
  readonly credential: Effect.Effect<ChatGptAccess, SignedOut | RefreshFailed | StoreUnavailable>
  readonly refreshRejectedAccess: (
    rejected: ChatGptAccess,
  ) => Effect.Effect<ChatGptAccess, SignedOut | RefreshFailed | StoreUnavailable>
  readonly signOut: Effect.Effect<void, StoreUnavailable>
}

const signedIn = ({ accountId, expiresAt }: ChatGptCredential): SignedIn => ({
  _tag: 'SignedIn',
  accountId,
  expiresAt,
})

const signInTimeout = {
  duration: Duration.minutes(15),
  orElse: () => Effect.fail(new SignInFailed({ reason: 'TimedOut' })),
}

const makeAuth = Effect.gen(function* () {
  const store = yield* CredentialStore
  const oauth = codexOAuth(yield* HttpClient.HttpClient)
  const writes = yield* Semaphore.make(1)

  const browser = Effect.fn(function* (onPrompt: ChatGptSignIn['onPrompt']) {
    const { state, verifier, url } = browserAuthorization()
    const wait = yield* chatGptCallback(state)

    yield* onPrompt({ _tag: 'Browser', url })

    return yield* oauth.exchange('Browser', yield* wait, verifier)
  }, Effect.scoped)

  const device = Effect.fn(function* (onPrompt: ChatGptSignIn['onPrompt']) {
    const code = yield* oauth.start

    yield* onPrompt({ _tag: 'Device', url: deviceVerificationUrl, userCode: code.user_code })

    const grant = yield* oauth.awaitDeviceGrant(code)

    return yield* oauth.exchange('Device', grant.authorization_code, grant.code_verifier)
  })

  const signIn = Effect.fn(function* ({ method, onPrompt }: ChatGptSignIn) {
    const credential = yield* (method === 'Browser' ? browser(onPrompt) : device(onPrompt)).pipe(
      Effect.catchTag('OAuthFailure', ({ reason }) => Effect.fail(new SignInFailed({ reason }))),
      Effect.timeoutOrElse(signInTimeout),
    )

    yield* writes.withPermit(store.set(credential))

    return signedIn(credential)
  })

  const refresh = Effect.fn(function* (stored: ChatGptCredential) {
    const next = yield* oauth.refresh(stored.refreshToken).pipe(
      Effect.catchTag(
        'OAuthFailure',
        ({ reason }): Effect.Effect<never, RefreshFailed | SignedOut | StoreUnavailable> => {
          if (reason !== 'Rejected') {
            return Effect.fail(new RefreshFailed({ reason }))
          }

          return store.delete.pipe(
            Effect.andThen(Effect.fail(new SignedOut({ reason: 'RefreshRejected' }))),
          )
        },
      ),
    )

    yield* store.set(next)

    return next
  })

  const resolve = Effect.fnUntraced(function* (rejected?: ChatGptAccess) {
    const stored = yield* store.get

    if (Option.isNone(stored)) {
      return yield* Effect.fail(new SignedOut({ reason: 'NoCredential' }))
    }

    const now = yield* DateTime.now
    const stillAccepted = !rejected || !Equal.equals(stored.value.accessToken, rejected.accessToken)

    const credential =
      stillAccepted &&
      DateTime.isGreaterThan(stored.value.expiresAt, DateTime.addDuration(now, '1 minute'))
        ? stored.value
        : yield* refresh(stored.value)

    return { accessToken: credential.accessToken, accountId: credential.accountId }
  })

  const inFlight = yield* Cache.make({
    capacity: 1,
    timeToLive: 0,
    lookup: (_key: null) => writes.withPermit(resolve()),
  })

  return ChatGptAuth.of({
    signIn,
    status: Effect.map(
      store.get,
      Option.match({ onNone: (): ChatGptSignInState => ({ _tag: 'SignedOut' }), onSome: signedIn }),
    ),
    credential: Cache.get(inFlight, null),
    refreshRejectedAccess: (rejected) => writes.withPermit(resolve(rejected)),
    signOut: writes.withPermit(store.delete),
  })
})

export class ChatGptAuth extends Context.Service<ChatGptAuth, ChatGptAuthService>()(
  '@harness/provider-codex/ChatGptAuth',
) {
  static readonly layer = Layer.effect(ChatGptAuth, makeAuth)
  static readonly layerBun = ChatGptAuth.layer.pipe(
    Layer.provide([CredentialStore.layerBun, FetchHttpClient.layer]),
  )
}
