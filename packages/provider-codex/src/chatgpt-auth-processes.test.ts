import { beforeAll, describe, expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { Deferred, Effect, Fiber, Layer, Option, Redacted } from 'effect'
import type { Scope } from 'effect'
import type { HttpClientRequest } from 'effect/http'
import { TestClock } from 'effect/testing'

import { fileStore, startAuthProcess } from './chatgpt-auth-process.fixture.ts'
import {
  accessToken,
  accountId,
  authLayer,
  entry,
  nextRefresh,
  unexpected,
} from './chatgpt-auth.fixture.ts'
import { ChatGptAuth } from './chatgpt-auth.ts'
import { CredentialLock } from './credential-lock.ts'
import { CredentialStore } from './credential-store.ts'

const signedInRefresh = 'signed-in-refresh-fixture'

const withFiles = <A, E>(
  scenario: (credentialFile: string, lockFile: string) => Effect.Effect<A, E, Scope.Scope>,
) =>
  Effect.acquireUseRelease(
    Effect.promise(() => mkdtemp(join(tmpdir(), 'chatgpt-auth-'))),
    (directory) => {
      const credentialFile = join(directory, 'credential.json')

      return Effect.sync(() => writeFileSync(credentialFile, Redacted.value(entry))).pipe(
        Effect.andThen(Effect.scoped(scenario(credentialFile, join(directory, 'chatgpt.lock')))),
        Effect.provide(TestClock.layer()),
      )
    },
    (directory) => Effect.promise(() => rm(directory, { recursive: true, force: true })),
  )

const run = <A, E>(scenario: Effect.Effect<A, E>) =>
  Effect.runPromise(scenario.pipe(Effect.timeout('30 seconds')))

const deviceSignIn = Effect.fn(function* (request: HttpClientRequest.HttpClientRequest) {
  switch (new URL(request.url).pathname) {
    case '/api/accounts/deviceauth/usercode':
      return Response.json({ device_auth_id: 'device-id', user_code: 'DEV-CODE', interval: '2' })
    case '/api/accounts/deviceauth/token':
      return Response.json({ authorization_code: 'grant', code_verifier: 'verifier' })
    case '/oauth/token':
      return Response.json({
        access_token: accessToken,
        refresh_token: signedInRefresh,
        expires_in: 600,
      })
    default:
      return yield* unexpected()
  }
})

const signOutDuringRefresh = () =>
  withFiles((credentialFile, lockFile) =>
    Effect.gen(function* () {
      const refresh = yield* startAuthProcess('refresh', credentialFile, lockFile)

      yield* refresh.printed('refreshing')

      const auth = yield* ChatGptAuth
      const store = yield* CredentialStore

      const signOut = yield* auth
        .signOut()
        .pipe(Effect.result, Effect.forkChild({ startImmediately: true }))

      yield* TestClock.adjust('100 millis')

      const pendingWhileRefreshing = signOut.pollUnsafe() === undefined
      const savedWhileRefreshing = Option.isSome(yield* store.get(accountId))

      yield* refresh.release

      yield* refresh.printed('done')

      yield* TestClock.adjust('1 second')

      return {
        pendingWhileRefreshing,
        savedWhileRefreshing,
        signOutResult: yield* Fiber.join(signOut),
        status: yield* auth.status,
        refreshExit: yield* refresh.exitCode,
      }
    }).pipe(
      Effect.provide(
        authLayer(
          unexpected,
          fileStore(credentialFile),
          0,
          CredentialLock.layerFile(lockFile).pipe(Layer.provide(BunFileSystem.layer)),
        ),
      ),
    ),
  )

const signInDuringRefresh = () =>
  withFiles((credentialFile, lockFile) =>
    Effect.gen(function* () {
      const prompted = yield* Deferred.make<void>()
      const auth = yield* ChatGptAuth
      const store = yield* CredentialStore

      const signIn = yield* auth
        .signIn({ method: 'Device', onPrompt: () => Deferred.succeed(prompted, undefined) })
        .pipe(Effect.result, Effect.forkChild({ startImmediately: true }))

      yield* Deferred.await(prompted)

      const refresh = yield* startAuthProcess('refresh', credentialFile, lockFile)

      yield* refresh.printed('refreshing')

      yield* TestClock.adjust('2 seconds')

      const signInResult = yield* Fiber.join(signIn)

      yield* refresh.release

      yield* refresh.printed('done')

      return {
        signInResult,
        saved: Option.map(yield* store.get(accountId), ({ refreshToken }) =>
          Redacted.value(refreshToken),
        ),
        refreshExit: yield* refresh.exitCode,
      }
    }).pipe(
      Effect.provide(
        authLayer(
          deviceSignIn,
          fileStore(credentialFile),
          0,
          CredentialLock.layerFile(lockFile, 0).pipe(Layer.provide(BunFileSystem.layer)),
        ),
      ),
    ),
  )

const signOutDuringSignIn = () =>
  withFiles((credentialFile, lockFile) =>
    Effect.gen(function* () {
      const prompted = yield* Deferred.make<void>()
      const auth = yield* ChatGptAuth

      const signIn = yield* auth
        .signIn({ method: 'Device', onPrompt: () => Deferred.succeed(prompted, undefined) })
        .pipe(Effect.result, Effect.forkChild({ startImmediately: true }))

      yield* Deferred.await(prompted)

      const signOut = yield* startAuthProcess('sign-out', credentialFile, lockFile)

      yield* signOut.printed('done')

      yield* TestClock.adjust('2 seconds')

      return {
        signInResult: yield* Fiber.join(signIn),
        status: yield* auth.status,
        signOutExit: yield* signOut.exitCode,
      }
    }).pipe(
      Effect.provide(
        authLayer(
          deviceSignIn,
          fileStore(credentialFile),
          0,
          CredentialLock.layerFile(lockFile).pipe(Layer.provide(BunFileSystem.layer)),
        ),
      ),
    ),
  )

describe('after another process signs out during a sign-in', () => {
  let observed: Effect.Success<ReturnType<typeof signOutDuringSignIn>>

  beforeAll(async () => {
    observed = await run(signOutDuringSignIn())
  })

  test('supersedes the pending sign-in and stays signed out', () => {
    expect(observed.signOutExit).toBe(0)

    expect(observed.signInResult).toMatchObject({
      _tag: 'Failure',
      failure: { _tag: 'SignInFailed', reason: 'Superseded' },
    })

    expect(observed.status).toEqual({ _tag: 'SignedOut' })
  })
})

describe('while another process refreshes the ChatGPT credential', () => {
  let signedOut: Effect.Success<ReturnType<typeof signOutDuringRefresh>>
  let signedIn: Effect.Success<ReturnType<typeof signInDuringRefresh>>

  beforeAll(async () => {
    const [outcomeOfSignOut, outcomeOfSignIn] = await run(
      Effect.all([signOutDuringRefresh(), signInDuringRefresh()]),
    )

    signedOut = outcomeOfSignOut

    signedIn = outcomeOfSignIn
  })

  test('keeps a sign-out final after the delayed refresh saves its rotation', () => {
    expect(signedOut.refreshExit).toBe(0)
    expect(signedOut.pendingWhileRefreshing).toBe(true)
    expect(signedOut.savedWhileRefreshing).toBe(true)
    expect(signedOut.signOutResult).toMatchObject({ _tag: 'Success' })
    expect(signedOut.status).toEqual({ _tag: 'SignedOut' })
  })

  test('refuses to save a new sign-in while the delayed refresh holds the lock', () => {
    expect(signedIn.refreshExit).toBe(0)

    expect(signedIn.signInResult).toMatchObject({
      _tag: 'Failure',
      failure: { _tag: 'StoreUnavailable', reason: 'LockTimeout' },
    })

    expect(signedIn.saved).toEqual(Option.some(nextRefresh))
  })
})
