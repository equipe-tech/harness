import { Effect, Layer, Schema } from 'effect'
import { Aead, Kdf, SecureRandom } from 'effect/crypto'

import type { EnvironmentId } from './ids.ts'

export const channelHeader = 'x-harness-channel'
export const sequenceHeader = 'x-harness-sequence'
export const ChannelId = Schema.String.check(Schema.isUUID(4))

const encoder = new TextEncoder()

const cryptoLayer = Layer.merge(Kdf.layerWebCrypto, Aead.layerWebCrypto).pipe(
  Layer.provide(SecureRandom.layerWebCrypto),
)

const channel = Effect.fnUntraced(function* (session: string, id: EnvironmentId, handle: string) {
  const kdf = yield* Kdf.Kdf
  const cipher = yield* Aead.Aead

  const material = yield* kdf.derive(Kdf.hkdfSha256, encoder.encode(session), {
    salt: encoder.encode(handle),
    info: encoder.encode(`harness.workspace.http.1.${id}`),
    length: 64,
  })

  const request = yield* Aead.key(Aead.aes256Gcm, material.subarray(0, 32))
  const reply = yield* Aead.key(Aead.aes256Gcm, material.subarray(32))

  return (path: string, sequence: number) => {
    const nonce = new Uint8Array(12)

    new DataView(nonce.buffer).setUint32(8, sequence)

    const options = { nonce, aad: encoder.encode(`POST ${path}`) }

    return {
      sealRequest: (bytes: Uint8Array) => cipher.encrypt(request, bytes, options),
      openRequest: (bytes: Uint8Array) => cipher.decrypt(request, bytes, options),
      sealReply: (bytes: Uint8Array) => cipher.encrypt(reply, bytes, options),
      openReply: (bytes: Uint8Array) => cipher.decrypt(reply, bytes, options),
    }
  }
})

export const workspaceChannel = (session: string, id: EnvironmentId, handle: string) =>
  channel(session, id, handle).pipe(Effect.provide(cryptoLayer))
