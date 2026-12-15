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
import type { ChatGptAccountId, ChatGptCredential, StoreUnavailable } from './credential-store.ts'

export type ChatGptAccess = Pick<ChatGptCredential, 'accessToken' | 'accountId'>

export type SignedIn = Pick<ChatGptCredential, 'accountId' | 'expiresAt' | 'email'> & {
  readonly _tag: 'SignedIn'
}

type Rotation = {
  readonly replaces: ChatGptCredential
  readonly credential: ChatGptCredential
}

type ChatGptSignInState = { readonly _tag: 'SignedOut' } | SignedIn

export type ChatGptSignInPrompt =
  | { readonly _tag: 'Browser'; readonly url: string }
  | { readonly _tag: 'Device'; readonly url: string; readonly userCode: Redacted.Redacted<string> }

interface ChatGptSignIn {
  readonly method: ChatGptSignInPrompt['_tag']
  readonly onPrompt: (prompt: ChatGptSignInPrompt) => Effect.Effect<void>
}

type AccessError = SignedOut | RefreshFailed | StoreUnavailable

interface ChatGptAuthService {
  readonly signIn: (
    options: ChatGptSignIn,
  ) => Effect.Effect<SignedIn, SignInFailed | StoreUnavailable>
  readonly accounts: Effect.Effect<ReadonlyArray<SignedIn>, StoreUnavailable>
  readonly status: Effect.Effect<ChatGptSignInState, StoreUnavailable>
  readonly credential: Effect.Effect<ChatGptAccess, AccessError>
  readonly accountCredential: (
    accountId: ChatGptAccountId,
    mode?: 'ReadOnly',
  ) => Effect.Effect<ChatGptAccess, AccessError>
  readonly refreshRejectedAccess: (
    rejected: ChatGptAccess,
  ) => Effect.Effect<ChatGptAccess, AccessError>
  readonly setDefault: (
    accountId: ChatGptAccountId,
  ) => Effect.Effect<void, SignedOut | StoreUnavailable>
  readonly signOut: (accountId?: ChatGptAccountId) => Effect.Effect<void, StoreUnavailable>
}

const access = ({ accountId, accessToken }: ChatGptCredential): ChatGptAccess => ({
  accountId,
  accessToken,
})

const signedIn = ({ accountId, expiresAt, email }: ChatGptCredential): SignedIn => ({
  _tag: 'SignedIn',
  accountId,
  expiresAt,
  ...(email !== undefined && { email }),
})

const requireAccount = (credential: ChatGptCredential, accountId: ChatGptAccountId) =>
  credential.accountId === accountId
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
  const unsaved = new Map<ChatGptAccountId, Rotation>()

  const forgetRotation = (accountId: ChatGptAccountId) =>
    Effect.sync(() => {
      unsaved.delete(accountId)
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
      store.accounts.pipe(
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

        yield* forgetRotation(credential.accountId)
      }).pipe(Effect.uninterruptible),
    )

    return signedIn(credential)
  }, Effect.scoped)

  const persistRotation = Effect.fn(function* (rotation: Rotation) {
    const { accountId } = rotation.credential
    const saved = yield* Effect.result(store.set(rotation.credential))

    if (saved._tag === 'Failure') {
      unsaved.set(accountId, rotation)
    } else {
      unsaved.delete(accountId)
    }
  })

  const requireSaved = Effect.fnUntraced(function* (
    stored: Option.Option<ChatGptCredential>,
    accountId: ChatGptAccountId,
  ) {
    if (Option.isNone(stored)) {
      return yield* new SignedOut({ reason: 'NoCredential' })
    }

    return yield* requireAccount(stored.value, accountId)
  })

  const recoverRejected = Effect.fn(function* (rejected: ChatGptCredential) {
    const { accountId } = rejected

    yield* forgetRotation(accountId)

    const current = yield* store.get(accountId)

    if (Option.isSome(current)) {
      if (!Equal.equals(current.value.refreshToken, rejected.refreshToken)) {
        return current.value
      }

      yield* store.delete(accountId)
    }

    return yield* Effect.fail(new SignedOut({ reason: 'RefreshRejected' }))
  })

  const refresh = Effect.fn(function* (stored: ChatGptCredential) {
    const result = yield* Effect.result(oauth.refresh(stored.refreshToken))

    if (result._tag === 'Failure') {
      const { reason } = result.failure

      return reason === 'Rejected'
        ? yield* recoverRejected(stored)
        : yield* Effect.fail(new RefreshFailed({ reason }))
    }

    const issued = yield* requireAccount(result.success, stored.accountId)

    const email = issued.email ?? stored.email

    const renewed: ChatGptCredential = email === undefined ? issued : { ...issued, email }

    yield* requireSaved(yield* store.get(stored.accountId), stored.accountId)

    yield* persistRotation({
      replaces: unsaved.get(stored.accountId)?.replaces ?? stored,
      credential: renewed,
    })

    return renewed
  }, Effect.uninterruptible)

  const accounts = Effect.flatMap(store.accounts, (ids) =>
    Effect.forEach(ids, (accountId) =>
      Effect.map(store.get(accountId), (saved) => Option.map(saved, signedIn)),
    ).pipe(Effect.map((saved) => saved.flatMap((entry) => Option.toArray(entry)))),
  )

  const defaultAccount = Effect.flatMap(accounts, ([first]) =>
    first === undefined
      ? Effect.fail(new SignedOut({ reason: 'NoCredential' }))
      : Effect.succeed(first.accountId),
  )

  const readCredential = Effect.fnUntraced(function* (
    accountId: ChatGptAccountId,
    mode: 'ReadOnly' | 'Persist',
  ) {
    const saved = yield* store.get(accountId)
    const pending = unsaved.get(accountId)

    if (!pending || !Equal.equals(saved, Option.some(pending.replaces))) {
      if (mode === 'Persist') {
        yield* forgetRotation(accountId)
      }

      return yield* requireSaved(saved, accountId)
    }

    if (mode === 'Persist') {
      yield* Effect.uninterruptible(persistRotation(pending))
    }

    return pending.credential
  })

  const resolve = Effect.fnUntraced(function* (
    requested: ChatGptAccountId | undefined,
    rejected?: ChatGptAccess,
  ) {
    const accountId = requested ?? (yield* defaultAccount)
    const stored = yield* readCredential(accountId, 'Persist')
    const now = yield* DateTime.now
    const stillAccepted = !rejected || !Equal.equals(stored.accessToken, rejected.accessToken)

    const credential =
      stillAccepted &&
      DateTime.isGreaterThan(stored.expiresAt, DateTime.addDuration(now, '1 minute'))
        ? stored
        : yield* refresh(stored)

    return access(credential)
  })

  const inFlight = yield* Cache.make({
    capacity: 16,
    timeToLive: 0,
    lookup: (accountId: ChatGptAccountId | null) =>
      lock.exclusive(() => resolve(accountId ?? undefined)),
  })

  const removeAccount = (accountId: ChatGptAccountId) =>
    Effect.andThen(store.delete(accountId), forgetRotation(accountId))

  return ChatGptAuth.of({
    signIn,
    accounts,
    status: Effect.map(accounts, (saved): ChatGptSignInState => saved[0] ?? { _tag: 'SignedOut' }),
    credential: Cache.get(inFlight, null),
    accountCredential: (accountId, mode) =>
      mode === 'ReadOnly'
        ? lock.exclusive(() => Effect.map(readCredential(accountId, mode), access))
        : Cache.get(inFlight, accountId),
    refreshRejectedAccess: (rejected) =>
      lock
        .exclusive(() => resolve(rejected.accountId, rejected))
        .pipe(Effect.forkIn(scope), Effect.flatMap(Fiber.join)),
    setDefault: (accountId) =>
      lock
        .exclusive(() => store.setDefault(accountId))
        .pipe(
          Effect.flatMap((found) =>
            found ? Effect.void : Effect.fail(new SignedOut({ reason: 'NoCredential' })),
          ),
        ),
    signOut: (accountId) =>
      Effect.gen(function* () {
        yield* lock.exclusive(({ increment }) => increment)

        yield* lock.exclusive(() =>
          accountId === undefined
            ? Effect.andThen(
                store.clear,
                Effect.sync(() => unsaved.clear()),
              )
            : removeAccount(accountId),
        )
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
