import { afterAll, beforeAll, expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { WorkspaceRpc, workspaceRpcPath } from '@harness/contracts/workspace-rpc'
import { Effect, Exit, FileSystem, Layer, Redacted, Scope, Stream } from 'effect'
import type { Mac, SecureRandom } from 'effect/crypto'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { RpcClient, RpcSerialization } from 'effect/rpc'

import {
  mintPairingToken,
  mintSessionCookie,
  pairingRedemptions,
  sessionCrypto,
  sessionKey,
  verifySessionCookie,
} from './browser-session.ts'
import { previewProjectFolders } from './preview-workspace.ts'
import { serveWorkspace } from './server.ts'
import { workspaceStream } from './workspace-rpc.fixture.ts'
import { localWorkspace } from './workspace.ts'

const minted = Date.UTC(2026, 0, 1)
const minute = 60_000
const day = 24 * 60 * minute
const keyBytes = crypto.getRandomValues(new Uint8Array(32))
const otherKeyBytes = crypto.getRandomValues(new Uint8Array(32))
const bearer = Redacted.make('browser-session-fixture')
const scope = Scope.makeUnsafe()

const withKeys = <A>(
  run: (
    key: Mac.Key,
    other: Mac.Key,
  ) => Effect.Effect<A, never, Mac.Mac | SecureRandom.SecureRandom>,
) =>
  Effect.gen(function* () {
    return yield* run(yield* sessionKey(keyBytes), yield* sessionKey(otherKeyBytes))
  }).pipe(Effect.provide(sessionCrypto), Effect.runPromise)

const replaceExpiry = (credential: string, expiresAt: number) =>
  [String(expiresAt), ...credential.split('.').slice(1)].join('.')

let url: URL

beforeAll(async () => {
  url = await Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-browser-session-' })

    const server = yield* serveWorkspace({
      port: 0,
      access: { token: bearer, sessionKey: keyBytes },
      workspace: localWorkspace(join(directory, 'threads.sqlite')),
      folders: previewProjectFolders,
    })

    return server.url
  }).pipe(
    Effect.provideService(Scope.Scope, scope),
    Effect.provide(BunServices.layer),
    Effect.runPromise,
  )
})

afterAll(() => Effect.runPromise(Scope.close(scope, Exit.void)))

const pairingToken = () => withKeys((key) => mintPairingToken(key, Date.now()))

const pair = (token: string, origin = url.origin) =>
  fetch(new URL('/session', url), { method: 'POST', headers: { Origin: origin }, body: token })

const signIn = async () => {
  const response = await pair(await pairingToken())

  return response.headers.get('set-cookie')?.split(';')[0] ?? ''
}

const readWorkspace = (headers: Record<string, string>) =>
  Effect.gen(function* () {
    const http = Layer.effect(
      HttpClient.HttpClient,
      Effect.map(
        HttpClient.HttpClient,
        HttpClient.mapRequest(HttpClientRequest.setHeaders({ Origin: url.origin, ...headers })),
      ),
    ).pipe(Layer.provide(FetchHttpClient.layer))

    const client = yield* RpcClient.make(WorkspaceRpc).pipe(
      Effect.provide(
        RpcClient.layerProtocolHttp({ url: new URL(workspaceRpcPath, url).href }).pipe(
          Layer.provide([http, RpcSerialization.layerJson]),
        ),
      ),
    )

    const settings = yield* Effect.exit(client.GetNewChat())

    const live = yield* workspaceStream(url, (socket) => socket.WatchWorkspace(), headers).pipe(
      Stream.runHead,
      Effect.exit,
    )

    return { http: Exit.isSuccess(settings), socket: Exit.isSuccess(live) }
  }).pipe(Effect.scoped, Effect.runPromise)

test('redeems a pairing token once', async () => {
  const redeemed = await withKeys((key) =>
    Effect.gen(function* () {
      const redeem = pairingRedemptions(key, minted)
      const token = yield* mintPairingToken(key, minted)

      return [yield* redeem(token, minted + minute), yield* redeem(token, minted + 2 * minute)]
    }),
  )

  expect(redeemed).toEqual([true, false])
})

test('rejects a pairing token after five minutes', async () => {
  const redeemed = await withKeys((key) =>
    Effect.gen(function* () {
      const token = yield* mintPairingToken(key, minted)

      return yield* pairingRedemptions(key, minted)(token, minted + 5 * minute)
    }),
  )

  expect(redeemed).toBe(false)
})

test('rejects a pairing token minted before the server started', async () => {
  const redeemed = await withKeys((key) =>
    Effect.gen(function* () {
      const token = yield* mintPairingToken(key, minted)

      return yield* pairingRedemptions(key, minted + 1)(token, minted + minute)
    }),
  )

  expect(redeemed).toBe(false)
})

test('rejects a pairing token with a changed expiry or another key', async () => {
  const redeemed = await withKeys((key, other) =>
    Effect.gen(function* () {
      const token = yield* mintPairingToken(key, minted)
      const foreign = yield* mintPairingToken(other, minted)
      const redeem = pairingRedemptions(key, minted)

      return [
        yield* redeem(replaceExpiry(token, minted + day), minted + minute),
        yield* redeem(foreign, minted + minute),
      ]
    }),
  )

  expect(redeemed).toEqual([false, false])
})

test('accepts a session cookie for thirty days and only with its own key and expiry', async () => {
  const accepted = await withKeys((key, other) =>
    Effect.gen(function* () {
      const cookie = yield* mintSessionCookie(key, minted)

      return [
        yield* verifySessionCookie(key, cookie, minted + 29 * day),
        yield* verifySessionCookie(key, cookie, minted + 30 * day),
        yield* verifySessionCookie(key, replaceExpiry(cookie, minted + 60 * day), minted + day),
        yield* verifySessionCookie(other, cookie, minted + day),
      ]
    }),
  )

  expect(accepted).toEqual([true, false, false, false])
})

test('pairs the browser once with an HttpOnly session cookie that unlocks the app page', async () => {
  const token = await pairingToken()

  const locked = await fetch(new URL('/', url)).then((response) => response.text())

  const paired = await pair(token)

  const reused = await pair(token)

  const cookie = paired.headers.get('set-cookie') ?? ''

  const app = await fetch(new URL('/', url), {
    headers: { Cookie: cookie.split(';')[0] ?? '' },
  }).then((response) => response.text())

  expect(locked).not.toContain('id="app"')
  expect(paired.status).toBe(204)
  expect(cookie).toContain(`harness-session-${url.port}=`)
  expect(cookie).toContain('HttpOnly')
  expect(cookie).toContain('SameSite=Strict')
  expect(reused.status).toBe(401)
  expect(app).toContain('id="app"')
})

test('authorizes workspace RPC and the live socket with the session cookie or the bearer', async () => {
  const cookie = await signIn()

  const [withCookie, withBearer, without] = await Promise.all([
    readWorkspace({ Cookie: cookie }),
    readWorkspace({ Authorization: `Bearer ${Redacted.value(bearer)}` }),
    readWorkspace({}),
  ])

  expect(withCookie).toEqual({ http: true, socket: true })
  expect(withBearer).toEqual({ http: true, socket: true })
  expect(without).toEqual({ http: false, socket: false })
})

test('rejects a request from another origin that carries a valid session cookie', async () => {
  const cookie = await signIn()

  const command = await fetch(new URL(workspaceRpcPath, url), {
    method: 'POST',
    headers: { Origin: 'http://localhost:3000', Cookie: cookie },
  })

  const pairing = await pair(await pairingToken(), 'http://localhost:3000')

  expect(command.status).toBe(403)
  expect(pairing.status).toBe(403)
})
