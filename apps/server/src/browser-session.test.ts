import { afterAll, beforeAll, expect, test } from 'bun:test'

import { EnvironmentId } from '@harness/contracts/ids'
import {
  WorkspaceError,
  WorkspaceRpc,
  workspaceRpcPath,
  workspaceSocketPath,
} from '@harness/contracts/workspace-rpc'
import { Effect, Exit, Layer, Option, Redacted, Scope, Stream } from 'effect'
import type { Mac, SecureRandom } from 'effect/crypto'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { RpcClient, RpcSerialization } from 'effect/rpc'

import { serveForFile } from './attachments.fixture.ts'
import {
  mintSession,
  pairingCodes,
  sessionCrypto,
  sessionKey,
  verifySession,
  workspaceScope,
} from './browser-session.ts'
import { workspaceStream } from './workspace-rpc.fixture.ts'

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
  url = await serveForFile(scope, 'harness-browser-session-', {
    token: bearer,
    sessionKey: keyBytes,
  })
})

afterAll(() => Effect.runPromise(Scope.close(scope, Exit.void)))

const pairingToken = async () => {
  const response = await requestPairingLink({ Authorization: `Bearer ${Redacted.value(bearer)}` })

  return new URLSearchParams(new URL(await response.text()).hash.slice(1)).get('token') ?? ''
}

const pair = (token: string, origin = url.origin) =>
  fetch(new URL('/session', url), { method: 'POST', headers: { Origin: origin }, body: token })

const signIn = async () => (await pair(await pairingToken())).text()

const upgrade = (origin: string) =>
  new Promise<'Open' | 'Refused'>((resolve) => {
    const address = new URL(workspaceSocketPath, url)

    address.protocol = 'ws:'

    const socket = new WebSocket(address, { headers: { Origin: origin } })

    socket.addEventListener('open', () => {
      socket.close()

      resolve('Open')
    })

    socket.addEventListener('error', () => resolve('Refused'))
  })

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
      ? Option.isSome(live.value)
        ? 'Authorized'
        : 'Empty'
      : Option.match(Exit.findErrorOption(live), {
          onNone: () => 'Failed',
          onSome: (error) => (error instanceof WorkspaceError ? error.reason : 'Failed'),
        })

    return { http: statuses, socket }
  }).pipe(Effect.scoped, Effect.runPromise)

test('redeems a pairing code once and only before it expires', async () => {
  const redeemed = await withKeys(() =>
    Effect.gen(function* () {
      const codes = pairingCodes()
      const once = yield* codes.mint(minted)
      const late = yield* codes.mint(minted)

      return [
        yield* codes.redeem(once, minted + minute),
        yield* codes.redeem(once, minted + 2 * minute),
        yield* codes.redeem(late, minted + 5 * minute),
        yield* codes.redeem(`${once}x`, minted + minute),
      ]
    }),
  )

  expect(redeemed).toEqual(['Local', undefined, undefined, undefined])
})

const requestPairingLink = (headers: Record<string, string>) =>
  fetch(new URL('/pairing', url), { method: 'POST', headers: { Origin: url.origin, ...headers } })

test('mints a pairing link only for an authorized caller', async () => {
  const [withBearer, without] = await Promise.all([
    requestPairingLink({ Authorization: `Bearer ${Redacted.value(bearer)}` }),
    requestPairingLink({}),
  ])

  const link = await withBearer.text()

  expect(withBearer.status).toBe(200)
  expect(link).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/pair#token=[\w-]{43}$/u)
  expect(without.status).toBe(401)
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

  expect(accepted).toEqual(['Local', undefined, undefined, undefined])
})

test('a bound session cannot authorize a second database with the same key', async () => {
  const first = EnvironmentId.make(crypto.randomUUID())
  const second = EnvironmentId.make(crypto.randomUUID())

  const accepted = await withKeys((key) =>
    Effect.gen(function* () {
      const session = yield* mintSession(key, minted, first)
      const legacy = yield* mintSession(key, minted)

      return [
        yield* verifySession(key, session, minted, first),
        yield* verifySession(key, session, minted, second),
        yield* verifySession(key, session, minted),
        yield* verifySession(key, session, minted + 30 * day, first),
        yield* verifySession(key, legacy, minted, first),
      ]
    }),
  )

  expect(accepted).toEqual(['Local', undefined, undefined, undefined, 'Local'])
})

test('signs the node purpose separately from a browser session with the same binding', async () => {
  const id = EnvironmentId.make(crypto.randomUUID())
  const other = EnvironmentId.make(crypto.randomUUID())

  const accepted = await withKeys((key) =>
    Effect.gen(function* () {
      const browser = yield* mintSession(key, minted, id)
      const node = yield* mintSession(key, minted, id, 'Node')

      return [
        yield* verifySession(key, node, minted, id),
        yield* verifySession(key, node, minted, other),
        yield* verifySession(key, node, minted + 30 * day, id),
        yield* verifySession(key, browser.replace('.v1.', '.node-v1.'), minted, id),
        yield* verifySession(key, node.replace('.node-v1.', '.v1.'), minted, id),
      ]
    }),
  )

  expect(accepted).toEqual(['Node', undefined, undefined, undefined, undefined])
})

test('pairs the browser once and returns the session in the body without a cookie', async () => {
  const token = await pairingToken()

  const paired = await pair(token)

  const session = await paired.text()

  const reused = await pair(token)

  const scope = paired.headers.get('x-harness-workspace-scope')

  const [expected, different] = await withKeys((key, other) =>
    Effect.all([workspaceScope(key), workspaceScope(other)]),
  )

  expect(scope).toBe(expected)
  expect(scope).not.toBe(different)
  expect(reused.headers.get('x-harness-workspace-scope')).toBeNull()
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

  const [foreignSocket, ownSocket] = await Promise.all([
    upgrade('http://localhost:3000'),
    upgrade(url.origin),
  ])

  expect(command.status).toBe(403)
  expect(pairing.status).toBe(403)
  expect(foreignSocket).toBe('Refused')
  expect(ownSocket).toBe('Open')
})
