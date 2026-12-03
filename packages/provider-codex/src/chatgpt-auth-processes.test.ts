import { beforeAll, describe, expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Deferred, Effect, Fiber, Option, Redacted } from 'effect'
import type { HttpClientRequest } from 'effect/http'
import { TestClock } from 'effect/testing'

import { fileStore, startRefreshProcess } from './chatgpt-auth-process.fixture.ts'
import { accessToken, authLayer, entry, run, unexpected } from './chatgpt-auth.fixture.ts'
import { ChatGptAuth } from './chatgpt-auth.ts'
import { CredentialLock } from './credential-lock.ts'
import { CredentialStore } from './credential-store.ts'

const signedInRefresh = 'signed-in-refresh-fixture'

const withFiles = async <A>(
  scenario: (credentialFile: string, lockFile: string) => Promise<A>,
): Promise<A> => {
  const directory = await mkdtemp(join(tmpdir(), 'chatgpt-auth-'))

  const credentialFile = join(directory, 'credential.json')

  writeFileSync(credentialFile, Redacted.value(entry))

  try {
    return await scenario(credentialFile, join(directory, 'chatgpt.lock'))
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

const deviceSignIn = (exchanged: Deferred.Deferred<void>) =>
  Effect.fn(function* (request: HttpClientRequest.HttpClientRequest) {
    switch (new URL(request.url).pathname) {
      case '/api/accounts/deviceauth/usercode':
        return Response.json({ device_auth_id: 'device-id', user_code: 'DEV-CODE', interval: '2' })
      case '/api/accounts/deviceauth/token':
        return Response.json({ authorization_code: 'grant', code_verifier: 'verifier' })
      case '/oauth/token':
        yield* Deferred.succeed(exchanged, undefined)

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
    run(
      Effect.gen(function* () {
        const refresh = startRefreshProcess(credentialFile, lockFile)

        yield* refresh.printed('refreshing')

        const auth = yield* ChatGptAuth
        const signOut = yield* auth.signOut.pipe(Effect.forkChild({ startImmediately: true }))

        yield* refresh.release

        yield* refresh.printed('done')

        yield* TestClock.adjust('1 second')

        yield* Fiber.join(signOut)

        return { status: yield* auth.status, refreshExit: yield* refresh.exitCode }
      }).pipe(
        Effect.provide(
          authLayer(unexpected, fileStore(credentialFile), 0, CredentialLock.layerFile(lockFile)),
        ),
      ),
    ),
  )

const signInDuringRefresh = () =>
  withFiles((credentialFile, lockFile) =>
    run(
      Effect.gen(function* () {
        const prompted = yield* Deferred.make<void>()
        const exchanged = yield* Deferred.make<void>()

        return yield* Effect.gen(function* () {
          const auth = yield* ChatGptAuth
          const store = yield* CredentialStore

          const signIn = yield* auth
            .signIn({ method: 'Device', onPrompt: () => Deferred.succeed(prompted, undefined) })
            .pipe(Effect.forkChild({ startImmediately: true }))

          yield* Deferred.await(prompted)

          const refresh = startRefreshProcess(credentialFile, lockFile)

          yield* refresh.printed('refreshing')

          yield* TestClock.adjust('2 seconds')

          yield* Deferred.await(exchanged)

          yield* refresh.release

          yield* refresh.printed('done')

          yield* TestClock.adjust('1 second')

          return {
            signedIn: yield* Fiber.join(signIn),
            saved: Option.map(yield* store.get, ({ refreshToken }) => Redacted.value(refreshToken)),
            refreshExit: yield* refresh.exitCode,
          }
        }).pipe(
          Effect.provide(
            authLayer(
              deviceSignIn(exchanged),
              fileStore(credentialFile),
              0,
              CredentialLock.layerFile(lockFile),
            ),
          ),
        )
      }),
    ),
  )

describe('while another process refreshes the ChatGPT credential', () => {
  let signedOut: Awaited<ReturnType<typeof signOutDuringRefresh>>
  let signedIn: Awaited<ReturnType<typeof signInDuringRefresh>>

  beforeAll(async () => {
    signedOut = await signOutDuringRefresh()

    signedIn = await signInDuringRefresh()
  })

  test('keeps a sign-out final after the delayed refresh saves its rotation', () => {
    expect(signedOut.refreshExit).toBe(0)
    expect(signedOut.status).toEqual({ _tag: 'SignedOut' })
  })

  test('keeps a new sign-in instead of the delayed refresh rotation', () => {
    expect(signedIn.refreshExit).toBe(0)
    expect(signedIn.signedIn).toMatchObject({ _tag: 'SignedIn', accountId: 'acct-test' })
    expect(signedIn.saved).toEqual(Option.some(signedInRefresh))
  })
})
