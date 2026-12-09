import { afterAll, beforeAll, expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { WorkspaceError, WorkspaceRpc, workspaceRpcPath } from '@harness/contracts/workspace-rpc'
import { Effect, Exit, FileSystem, Layer, Option, Redacted, Scope, Stream } from 'effect'
import type { Mac, SecureRandom } from 'effect/crypto'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { RpcClient, RpcSerialization } from 'effect/rpc'

import {
  mintPairingToken,
  mintSession,
  pairingRedemptions,
  sessionCrypto,
  sessionKey,
  verifySession,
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
      token: bearer,
      sessionKey: keyBytes,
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

const signIn = async () => (await pair(await pairingToken())).text()

const readWorkspace = (credential?: string) =>
  Effect.gen(function* () {
    const headers = credential === undefined ? {} : { authorization: `Bearer ${credential}` }
    const statuses: Array<number> = []

    const http = Layer.effect(
      HttpClient.HttpClient,
      Effect.map(HttpClient.HttpClient, (client) =>
        client.pipe(
          HttpClient.mapRequest(HttpClientRequest.setHeaders({ Origin: url.origin, ...headers })),
          HttpClient.tap((response) => Effect.sync(() => statuses.push(response.status))),
        ),
      ),
    ).pipe(Layer.provide(FetchHttpClient.layer))

    const client = yield* RpcClient.make(WorkspaceRpc).pipe(
      Effect.provide(
        RpcClient.layerProtocolHttp({ url: new URL(workspaceRpcPath, url).href }).pipe(
          Layer.provide([http, RpcSerialization.layerJson]),
        ),
      ),
    )

    yield* Effect.exit(client.GetNewChat())

    const live = yield* workspaceStream(url, (socket) =>
      socket.WatchWorkspace(undefined, { headers }),
    ).pipe(Stream.runHead, Effect.exit)

    const socket = Exit.isSuccess(live)
      ? 'Authorized'
      : Option.match(Exit.findErrorOption(live), {
          onNone: () => 'Failed',
          onSome: (error) => (error instanceof WorkspaceError ? error.reason : 'Failed'),
        })

    return { http: statuses, socket }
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

test('accepts a session for thirty days and only with its own key and expiry', async () => {
  const accepted = await withKeys((key, other) =>
    Effect.gen(function* () {
      const session = yield* mintSession(key, minted)

      return [
        yield* verifySession(key, session, minted + 29 * day),
        yield* verifySession(key, session, minted + 30 * day),
        yield* verifySession(key, replaceExpiry(session, minted + 60 * day), minted + day),
        yield* verifySession(other, session, minted + day),
      ]
    }),
  )

  expect(accepted).toEqual([true, false, false, false])
})

test('pairs the browser once and returns the session in the body without a cookie', async () => {
  const token = await pairingToken()

  const paired = await pair(token)

  const session = await paired.text()

  const reused = await pair(token)

  expect(paired.status).toBe(200)
  expect(paired.headers.get('set-cookie')).toBeNull()
  expect(session).toMatch(/^\d+\.[\w-]{43}$/u)
  expect(reused.status).toBe(401)
})

test('authorizes workspace RPC and the live socket with the redeemed session or the CLI bearer', async () => {
  const session = await signIn()

  const [withSession, withBearer, without] = await Promise.all([
    readWorkspace(session),
    readWorkspace(Redacted.value(bearer)),
    readWorkspace(),
  ])

  expect(withSession).toEqual({ http: [200], socket: 'Authorized' })
  expect(withBearer).toEqual({ http: [200], socket: 'Authorized' })
  expect(without).toEqual({ http: [401], socket: 'Unauthorized' })
})

test('rejects an expired or tampered session', async () => {
  const [expired, valid] = await withKeys((key) =>
    Effect.all([mintSession(key, Date.now() - 31 * day), mintSession(key, Date.now())]),
  )

  const results = await Promise.all([
    readWorkspace(expired),
    readWorkspace(replaceExpiry(valid, Date.now() + 60 * day)),
  ])

  expect(results).toEqual([
    { http: [401], socket: 'Unauthorized' },
    { http: [401], socket: 'Unauthorized' },
  ])
})

test('rejects a request from another origin that carries a valid session', async () => {
  const session = await signIn()

  const command = await fetch(new URL(workspaceRpcPath, url), {
    method: 'POST',
    headers: { Origin: 'http://localhost:3000', Authorization: `Bearer ${session}` },
  })

  const pairing = await pair(await pairingToken(), 'http://localhost:3000')

  expect(command.status).toBe(403)
  expect(pairing.status).toBe(403)
})
