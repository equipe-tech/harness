import { Cache, Context, DateTime, Duration, Effect, Equal, Fiber, Layer, Option } from 'effect'
import type { Redacted } from 'effect'
import { FetchHttpClient, HttpClient } from 'effect/http'

import { RefreshFailed, SignedOut, SignInFailed } from './chatgpt-auth-error.ts'
import { chatGptCallback } from './chatgpt-callback.ts'
import {
  browserAuthorization,
  browserRedirect,
  callbackPort,
  codexOAuth,
  deviceRedirect,
  deviceVerificationUrl,
} from './chatgpt-oauth.ts'
import { CredentialLock } from './credential-lock.ts'
import { CredentialStore } from './credential-store.ts'
import type { ChatGptCredential, StoreUnavailable } from './credential-store.ts'

export { RefreshFailed, SignedOut, SignInFailed } from './chatgpt-auth-error.ts'

export type ChatGptAccess = Pick<ChatGptCredential, 'accessToken' | 'accountId'>

type SignedIn = Pick<ChatGptCredential, 'accountId' | 'expiresAt'> & { readonly _tag: 'SignedIn' }

type Rotation = {
  readonly replaces: ChatGptCredential
  readonly credential: ChatGptCredential
}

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
  readonly accountCredential: (
    accountId: ChatGptAccess['accountId'],
  ) => Effect.Effect<ChatGptAccess, SignedOut | RefreshFailed | StoreUnavailable>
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

const requireAccount = (
  credential: ChatGptCredential,
  accountId: ChatGptAccess['accountId'] | undefined,
) =>
  accountId === undefined || credential.accountId === accountId
    ? Effect.succeed(credential)
    : Effect.fail(new RefreshFailed({ reason: 'AccountChanged' }))

const signInTimeout = {
  duration: Duration.minutes(15),
  orElse: () => Effect.fail(new SignInFailed({ reason: 'TimedOut' })),
}

const makeAuth = Effect.fn(function* (port: number) {
  const store = yield* CredentialStore
  const lock = yield* CredentialLock
  const oauth = codexOAuth(yield* HttpClient.HttpClient)
  const scope = yield* Effect.scope
  let unsaved: Rotation | undefined

  const forgetRotation = Effect.sync(() => {
    unsaved = undefined
  })

  const browser = Effect.fn(function* (onPrompt: ChatGptSignIn['onPrompt']) {
    const { state, verifier, url } = browserAuthorization()
    const callback = yield* chatGptCallback(state, port)
    const redirectUri = browserRedirect(callback.port)

    yield* onPrompt({ _tag: 'Browser', url: url(redirectUri) })

    return yield* oauth.exchange(yield* callback.code, verifier, redirectUri)
  })

  const device = Effect.fn(function* (onPrompt: ChatGptSignIn['onPrompt']) {
    const code = yield* oauth.start

    yield* onPrompt({ _tag: 'Device', url: deviceVerificationUrl, userCode: code.user_code })

    const grant = yield* oauth.awaitDeviceGrant(code)

    return yield* oauth.exchange(grant.authorization_code, grant.code_verifier, deviceRedirect)
  })

  const signIn = Effect.fn(function* ({ method, onPrompt }: ChatGptSignIn) {
    const signOuts = yield* lock.exclusive(({ read }) =>
      store.get.pipe(
        Effect.asVoid,
        Effect.catchIf(
          ({ reason }) => reason === 'InvalidCredential',
          () => Effect.void,
        ),
        Effect.andThen(read),
      ),
    )

    const credential = yield* (method === 'Browser' ? browser(onPrompt) : device(onPrompt)).pipe(
      Effect.catchTag('OAuthFailure', ({ reason }) => Effect.fail(new SignInFailed({ reason }))),
      Effect.timeoutOrElse(signInTimeout),
    )

    yield* lock.exclusive(({ read }) =>
      Effect.gen(function* () {
        if ((yield* read) !== signOuts) {
          return yield* Effect.fail(new SignInFailed({ reason: 'Superseded' }))
        }

        yield* store.set(credential)

        yield* forgetRotation
      }).pipe(Effect.uninterruptible),
    )

    return signedIn(credential)
  }, Effect.scoped)

  const persistRotation = Effect.fn(function* (rotation: Rotation) {
    const saved = yield* Effect.result(store.set(rotation.credential))

    unsaved = saved._tag === 'Failure' ? rotation : undefined
  })

  const requireSaved = Effect.fnUntraced(function* (
    stored: Option.Option<ChatGptCredential>,
    accountId: ChatGptAccess['accountId'] | undefined,
  ) {
    if (Option.isNone(stored)) {
      return yield* new SignedOut({ reason: 'NoCredential' })
    }

    return yield* requireAccount(stored.value, accountId)
  })

  const recoverRejected = Effect.fn(function* (
    rejected: ChatGptCredential,
    accountId: ChatGptAccess['accountId'] | undefined,
  ) {
    yield* forgetRotation

    const current = yield* store.get

    if (Option.isSome(current)) {
      const credential = yield* requireAccount(current.value, accountId)

      if (!Equal.equals(credential.refreshToken, rejected.refreshToken)) {
        return credential
      }

      yield* store.delete
    }

    return yield* Effect.fail(new SignedOut({ reason: 'RefreshRejected' }))
  })

  const refresh = Effect.fn(function* (
    stored: ChatGptCredential,
    accountId: ChatGptAccess['accountId'] | undefined,
  ) {
    const result = yield* Effect.result(oauth.refresh(stored.refreshToken))

    if (result._tag === 'Failure') {
      const { reason } = result.failure

      return reason === 'Rejected'
        ? yield* recoverRejected(stored, accountId)
        : yield* Effect.fail(new RefreshFailed({ reason }))
    }

    const renewed = yield* requireAccount(result.success, accountId)

    if (accountId !== undefined) {
      yield* requireSaved(yield* store.get, accountId)
    }

    yield* persistRotation({ replaces: unsaved?.replaces ?? stored, credential: renewed })

    return renewed
  }, Effect.uninterruptible)

  const readCredential = Effect.fnUntraced(function* (
    accountId: ChatGptAccess['accountId'] | undefined,
  ) {
    const saved = yield* store.get
    const pending = unsaved

    if (!pending || !Equal.equals(saved, Option.some(pending.replaces))) {
      yield* forgetRotation

      return yield* requireSaved(saved, accountId)
    }

    yield* requireAccount(pending.replaces, accountId)

    const credential = yield* requireAccount(pending.credential, accountId)

    yield* Effect.uninterruptible(persistRotation(pending))

    return credential
  })

  const resolve = Effect.fnUntraced(function* (
    accountId: ChatGptAccess['accountId'] | undefined,
    rejected?: ChatGptAccess,
  ) {
    const stored = yield* readCredential(accountId)
    const now = yield* DateTime.now
    const stillAccepted = !rejected || !Equal.equals(stored.accessToken, rejected.accessToken)

    const credential =
      stillAccepted &&
      DateTime.isGreaterThan(stored.expiresAt, DateTime.addDuration(now, '1 minute'))
        ? stored
        : yield* refresh(stored, accountId)

    return { accessToken: credential.accessToken, accountId: credential.accountId }
  })

  const inFlight = yield* Cache.make({
    capacity: 16,
    timeToLive: 0,
    lookup: (accountId: ChatGptAccess['accountId'] | null) =>
      lock.exclusive(() => resolve(accountId ?? undefined)),
  })

  return ChatGptAuth.of({
    signIn,
    status: Effect.map(
      store.get,
      Option.match({ onNone: (): ChatGptSignInState => ({ _tag: 'SignedOut' }), onSome: signedIn }),
    ),
    credential: Cache.get(inFlight, null),
    accountCredential: (accountId) => Cache.get(inFlight, accountId),
    refreshRejectedAccess: (rejected) =>
      lock
        .exclusive(() => resolve(rejected.accountId, rejected))
        .pipe(Effect.forkIn(scope), Effect.flatMap(Fiber.join)),
    signOut: Effect.gen(function* () {
      yield* lock.exclusive(({ increment }) => increment)

      yield* lock.exclusive(() => Effect.andThen(store.delete, forgetRotation))
    }).pipe(Effect.uninterruptible),
  })
})

export class ChatGptAuth extends Context.Service<ChatGptAuth, ChatGptAuthService>()(
  '@harness/provider-codex/ChatGptAuth',
) {
  static layerWithCallbackPort(port: number) {
    return Layer.effect(ChatGptAuth, makeAuth(port))
  }

  static readonly layer = ChatGptAuth.layerWithCallbackPort(callbackPort)
  static readonly layerBun = ChatGptAuth.layer.pipe(
    Layer.provide([CredentialStore.layerBun, CredentialLock.layerBun, FetchHttpClient.layer]),
  )
}
