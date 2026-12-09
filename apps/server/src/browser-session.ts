import { Duration, Effect, Layer, Result } from 'effect'
import { Mac, SecureRandom } from 'effect/crypto'
import { Base64Url } from 'effect/encoding'

type SessionKey = Mac.Key

export const sessionKeyLength = 32

const pairingLifetime = Duration.toMillis(Duration.minutes(5))

export const sessionLifetime = Duration.days(30)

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

const expiry = (text: string, now: number) => {
  const instant = /^\d{1,15}$/u.test(text) ? Number(text) : 0

  return instant > now ? instant : undefined
}

export const mintPairingToken = (key: SessionKey, now: number) =>
  Effect.gen(function* () {
    const random = yield* SecureRandom.SecureRandom
    const nonce = Base64Url.encode(yield* random.randomBytes(16))
    const expiresAt = String(now + pairingLifetime)

    return [expiresAt, nonce, yield* sign(key, ['pair', expiresAt, nonce])].join('.')
  })

export const pairingLink = (server: URL, token: string) => {
  const link = new URL('/pair', server)

  link.hash = new URLSearchParams({ token }).toString()

  return link.href
}

export const pairingRedemptions = (key: SessionKey, startedAt: number) => {
  const redeemed = new Map<string, number>()

  const claim = (nonce: string, expiresAt: number, now: number) =>
    Effect.sync(() => {
      for (const [spent, until] of redeemed) {
        if (until <= now) {
          redeemed.delete(spent)
        }
      }

      if (redeemed.has(nonce)) {
        return false
      }

      redeemed.set(nonce, expiresAt)

      return true
    })

  return (token: string, now: number) =>
    Effect.gen(function* () {
      const [expiresAt = '', nonce = '', tag = '', ...rest] = token.split('.')
      const until = expiry(expiresAt, now)

      if (
        until === undefined ||
        until - pairingLifetime < startedAt ||
        nonce === '' ||
        rest.length > 0
      ) {
        return false
      }

      return (
        (yield* signs(key, tag, ['pair', expiresAt, nonce])) && (yield* claim(nonce, until, now))
      )
    })
}

export const mintSessionCookie = (key: SessionKey, now: number) =>
  Effect.gen(function* () {
    const expiresAt = String(now + Duration.toMillis(sessionLifetime))

    return `${expiresAt}.${yield* sign(key, ['session', expiresAt])}`
  })

export const verifySessionCookie = (key: SessionKey, cookie: string, now: number) =>
  Effect.gen(function* () {
    const [expiresAt = '', tag = '', ...rest] = cookie.split('.')

    return (
      expiry(expiresAt, now) !== undefined &&
      rest.length === 0 &&
      (yield* signs(key, tag, ['session', expiresAt]))
    )
  })
