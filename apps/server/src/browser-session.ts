import type { EnvironmentId } from '@harness/contracts/ids'
import {
  EnvironmentChallenge,
  environmentHeader,
  nodeProjectsCapability,
  pairingCapabilityHeader,
} from '@harness/contracts/workspace-environment'
import { Context, Duration, Effect, Layer, Option, Result, Schema } from 'effect'
import { Mac, SecureRandom } from 'effect/crypto'
import { Base64Url } from 'effect/encoding'
import type { Headers } from 'effect/http'

type SessionKey = Mac.Key

export type SessionPurpose = 'Local' | 'Node'

export const NodeSession = Context.Reference<boolean>('@harness/server/NodeSession', {
  defaultValue: () => false,
})

export const sessionKeyLength = 32

const pairingLifetime = Duration.toMillis(Duration.minutes(5))

const sessionLifetime = Duration.days(30)

export const sessionCrypto = Mac.layerWebCrypto.pipe(
  Layer.provideMerge(SecureRandom.layerWebCrypto),
)

export const sessionKey = (bytes: Uint8Array) => Effect.orDie(Mac.key(Mac.hmacSha256, bytes))

const encoder = new TextEncoder()

const message = (fields: ReadonlyArray<string>) => encoder.encode(fields.join('.'))

const sign = (key: SessionKey, fields: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const mac = yield* Mac.Mac

    return Base64Url.encode(yield* mac.sign(key, message(fields)))
  }).pipe(Effect.orDie)

const signs = (key: SessionKey, tag: string, fields: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const mac = yield* Mac.Mac
    const bytes = Base64Url.decode(tag)

    return Result.isSuccess(bytes) && (yield* mac.verify(key, bytes.success, message(fields)))
  }).pipe(Effect.orDie)

export const pairingLink = (server: URL, code: string) => {
  const link = new URL('/pair', server)

  link.hash = new URLSearchParams({ token: code }).toString()

  return link.href
}

export const pairingGrant = (headers: Headers.Headers, id?: EnvironmentId) => {
  const expected = headers[environmentHeader]
  const capability = headers[pairingCapabilityHeader]

  if (expected !== undefined && expected !== id) {
    return
  }

  if (capability === undefined) {
    return { purpose: 'Local', headers: {} } as const
  }

  if (expected !== undefined && capability === nodeProjectsCapability) {
    return { purpose: 'Node', headers: { [pairingCapabilityHeader]: capability } } as const
  }
}

export const pairingCodes = () => {
  const open = new Map<string, { until: number; purpose: SessionPurpose }>()

  const prune = (now: number) => {
    for (const [code, { until }] of open) {
      if (until <= now) {
        open.delete(code)
      }
    }
  }

  const mint = (now: number, purpose: SessionPurpose = 'Local') =>
    Effect.gen(function* () {
      const random = yield* SecureRandom.SecureRandom
      const code = Base64Url.encode(yield* random.randomBytes(32))

      prune(now)

      open.set(code, { until: now + pairingLifetime, purpose })

      return code
    }).pipe(Effect.orDie)

  const redeem = (code: string, now: number) =>
    Effect.sync(() => {
      const grant = open.get(code)

      open.delete(code)

      return grant && grant.until > now ? grant.purpose : undefined
    })

  return { mint, redeem }
}

export const workspaceScope = (key: SessionKey, id?: EnvironmentId) =>
  sign(key, id ? ['workspace', 'drafts', id] : ['workspace', 'drafts'])

const boundFields = (id: EnvironmentId, expires: string, purpose: SessionPurpose) => [
  purpose === 'Node' ? 'node-session-v1' : 'session',
  id,
  expires,
]

const version = { Local: 'v1', Node: 'node-v1' }

const purposeOf = (marker: string): SessionPurpose | undefined =>
  marker === version.Node ? 'Node' : marker === version.Local ? 'Local' : undefined

const boundSession = (
  key: SessionKey,
  id: EnvironmentId,
  expires: string,
  purpose: SessionPurpose,
) =>
  Effect.map(
    sign(key, boundFields(id, expires, purpose)),
    (tag) => `${expires}.${version[purpose]}.${tag}`,
  )

export const mintSession = (
  key: SessionKey,
  now: number,
  id?: EnvironmentId,
  purpose: SessionPurpose = 'Local',
) =>
  Effect.gen(function* () {
    const expires = String(now + Duration.toMillis(sessionLifetime))

    if (id) {
      return yield* boundSession(key, id, expires, purpose)
    }

    if (purpose === 'Node') {
      return yield* Effect.die('A node session requires an environment')
    }

    return `${expires}.${yield* sign(key, ['session', expires])}`
  })

export const verifySession = (
  key: SessionKey,
  session: string,
  now: number,
  id?: EnvironmentId,
): Effect.Effect<SessionPurpose | undefined, never, Mac.Mac> =>
  Effect.gen(function* () {
    const [expires = '', marker = '', tag, ...rest] = session.split('.')

    if (!(Number(expires) > now) || rest.length !== 0) {
      return
    }

    if (tag === undefined) {
      return (yield* signs(key, marker, ['session', expires])) ? 'Local' : undefined
    }

    const purpose = purposeOf(marker)

    if (!id || !purpose) {
      return
    }

    return (yield* signs(key, tag, boundFields(id, expires, purpose))) ? purpose : undefined
  })

const decodeChallenge = Schema.decodeUnknownOption(EnvironmentChallenge)

export const challengedSession = Effect.fnUntraced(function* (
  key: SessionKey,
  id: EnvironmentId,
  header: string | undefined,
  now: number,
) {
  const challenge = Option.getOrUndefined(decodeChallenge(header))

  if (!challenge || Number(challenge.expires) <= now) {
    return
  }

  const purpose = challenge.capability === nodeProjectsCapability ? 'Node' : 'Local'
  const session = yield* boundSession(key, id, challenge.expires, purpose)

  return { session, nonce: challenge.nonce }
})
