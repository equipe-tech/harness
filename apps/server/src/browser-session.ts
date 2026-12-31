import type { EnvironmentId } from '@harness/contracts/ids'
import { EnvironmentChallenge, environmentProof } from '@harness/contracts/workspace-environment'
import { Duration, Effect, Layer, Option, Result, Schema } from 'effect'
import { Mac, SecureRandom } from 'effect/crypto'
import { Base64Url } from 'effect/encoding'

type SessionKey = Mac.Key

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

export const pairingCodes = () => {
  const open = new Map<string, number>()

  const prune = (now: number) => {
    for (const [code, until] of open) {
      if (until <= now) {
        open.delete(code)
      }
    }
  }

  const mint = (now: number) =>
    Effect.gen(function* () {
      const random = yield* SecureRandom.SecureRandom
      const code = Base64Url.encode(yield* random.randomBytes(32))

      prune(now)

      open.set(code, now + pairingLifetime)

      return code
    }).pipe(Effect.orDie)

  const redeem = (code: string, now: number) =>
    Effect.sync(() => {
      const until = open.get(code)

      open.delete(code)

      return until !== undefined && until > now
    })

  return { mint, redeem }
}

export const workspaceScope = (key: SessionKey, id?: EnvironmentId) =>
  sign(key, id ? ['workspace', 'drafts', id] : ['workspace', 'drafts'])

const boundSession = (key: SessionKey, id: EnvironmentId, expires: string) =>
  Effect.map(sign(key, ['session', id, expires]), (tag) => `${expires}.v1.${tag}`)

export const mintSession = (key: SessionKey, now: number, id?: EnvironmentId) =>
  Effect.gen(function* () {
    const expires = String(now + Duration.toMillis(sessionLifetime))

    return id
      ? yield* boundSession(key, id, expires)
      : `${expires}.${yield* sign(key, ['session', expires])}`
  })

export const verifySession = (key: SessionKey, session: string, now: number, id?: EnvironmentId) =>
  Effect.gen(function* () {
    const [expires = '', version = '', tag, ...rest] = session.split('.')

    if (!(Number(expires) > now) || rest.length !== 0) {
      return false
    }

    return tag === undefined
      ? yield* signs(key, version, ['session', expires])
      : version === 'v1' && id !== undefined && (yield* signs(key, tag, ['session', id, expires]))
  })

const decodeChallenge = Schema.decodeUnknownOption(EnvironmentChallenge)

export const proveEnvironment = Effect.fnUntraced(function* (
  key: SessionKey,
  id: EnvironmentId,
  header: string | undefined,
  now: number,
) {
  const challenge = Option.getOrUndefined(decodeChallenge(header))

  if (!challenge || Number(challenge.expires) <= now) {
    return
  }

  const session = yield* boundSession(key, id, challenge.expires)

  return yield* environmentProof(session, id, challenge.nonce).pipe(Effect.orDie)
})
