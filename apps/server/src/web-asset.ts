import { HttpServerResponse } from 'effect/http'
import type { HttpServerRequest } from 'effect/http'

const smallestCompressed = 1024

export const compressible = (type: string, size: number) =>
  type.startsWith('text/') && size >= smallestCompressed

export const webAsset = (
  body: Uint8Array<ArrayBuffer>,
  type: string,
  staged?: Uint8Array<ArrayBuffer>,
) => {
  let digest: string | undefined

  let compressed = staged

  return {
    body,
    type,
    digest: () => (digest ??= new Bun.CryptoHasher('sha256').update(body).digest('base64url')),
    compressible: compressible(type, body.byteLength),
    gzip: () => (compressed ??= Bun.gzipSync(body)),
  }
}

export type WebAsset = ReturnType<typeof webAsset>

const prefersGzip = (accepted = '') => {
  const qualities = new Map(
    accepted.split(',').map((member) => {
      const [coding = '', ...parameters] = member
        .toLowerCase()
        .split(';')
        .map((part) => part.trim())

      const quality = parameters.find((parameter) => parameter.startsWith('q='))

      return [coding, quality === undefined ? 1 : Number(quality.slice(2))] as const
    }),
  )

  const gzip = qualities.get('gzip') ?? qualities.get('*') ?? 0

  return gzip > 0 && gzip >= (qualities.get('identity') ?? 0)
}

const matches = (condition = '', matchesTag: (candidate: string) => boolean) =>
  condition.trim() === '*' || (condition.match(/(?:W\/)?"[^"]*"/gu) ?? []).some(matchesTag)

export const webAssetResponse = (
  asset: WebAsset,
  { headers: incoming }: Pick<HttpServerRequest.HttpServerRequest, 'headers'>,
) => {
  const compressed = asset.compressible && prefersGzip(incoming['accept-encoding'])
  const tag = compressed ? `"${asset.digest()}-gzip"` : `"${asset.digest()}"`

  const headers = {
    ETag: compressed ? `W/${tag}` : tag,
    ...(asset.compressible && { Vary: 'Accept-Encoding' }),
  }

  if (!matches(incoming['if-match'] ?? '*', (candidate) => !compressed && candidate === tag)) {
    return HttpServerResponse.empty({ status: 412, headers })
  }

  if (matches(incoming['if-none-match'], (candidate) => candidate.endsWith(tag))) {
    return HttpServerResponse.empty({ status: 304, headers })
  }

  return HttpServerResponse.uint8Array(compressed ? asset.gzip() : asset.body, {
    contentType: asset.type,
    headers: { ...headers, ...(compressed && { 'Content-Encoding': 'gzip' }) },
  })
}
